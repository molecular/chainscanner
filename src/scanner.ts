import { binToHex } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import type { Cache } from './cache.ts';
import { buildContext, decodeTx } from './context.ts';
import { createDeriver } from './derive.ts';
import type { Electrum } from './electrum.ts';
import type { Owner, TxContext, XpubEntry } from './types.ts';

/** Headers this far below the tip are treated as final and cached on disk. */
const HEADER_CACHE_DEPTH = 10;

export interface ScanOptions {
  gapLimit: number;
  concurrency: number;
  /** Unix seconds; transactions in blocks from this time on, and unconfirmed ones, are left out. */
  cutoff?: number;
  log?: (message: string) => void;
}

export interface ScanStats {
  addressesChecked: number;
  addressesUsed: number;
  transactions: number;
  txFetched: number;
  txFromCache: number;
}

export const emptyStats = (): ScanStats => ({
  addressesChecked: 0,
  addressesUsed: 0,
  transactions: 0,
  txFetched: 0,
  txFromCache: 0,
});

/** Decoded transactions kept in memory; older ones are read from disk again when needed. */
const TX_MEMORY_LIMIT = 2000;

/** Parallel requests while prefetching. The server answers them over one connection. */
const PREFETCH_CONCURRENCY = 32;

export interface TxSource {
  /** A decoded transaction: from memory, else from disk, else from the server. */
  transaction(txid: string): Promise<TransactionBCH>;
  /** Make sure the transactions are in the disk cache, fetching the missing ones in parallel. */
  prefetch(txids: readonly string[]): Promise<void>;
}

export function createTxSource(electrum: Electrum, cache: Cache, stats: ScanStats): TxSource {
  // Insertion order doubles as age: a hit moves the entry to the end, the front is evicted.
  const recent = new Map<string, Promise<TransactionBCH>>();
  const downloads = new Map<string, Promise<string>>();
  const download = (txid: string): Promise<string> => {
    let promise = downloads.get(txid);
    if (!promise) {
      promise = (async () => {
        const hex = await electrum.transaction(txid);
        await cache.putTx(txid, hex);
        stats.txFetched++;
        return hex;
      })().finally(() => downloads.delete(txid));
      downloads.set(txid, promise);
    }
    return promise;
  };
  return {
    transaction(txid) {
      let promise = recent.get(txid);
      if (promise) {
        recent.delete(txid);
      } else {
        promise = (async () => {
          const cached = await cache.getTx(txid);
          if (cached !== undefined) stats.txFromCache++;
          return decodeTx(cached ?? (await download(txid)));
        })();
        // A failed load must not be remembered as the transaction.
        promise.catch(() => recent.delete(txid));
        if (recent.size >= TX_MEMORY_LIMIT) recent.delete(recent.keys().next().value!);
      }
      recent.set(txid, promise);
      return promise;
    },
    async prefetch(txids) {
      await mapLimit([...new Set(txids)], PREFETCH_CONCURRENCY, async (txid) => {
        if (!(await cache.hasTx(txid))) await download(txid);
      });
    },
  };
}

export type BlockTimes = (height: number) => Promise<number>;

/** Block times in unix seconds by height, read from the block headers (cached on disk). */
export function createBlockTimes(electrum: Electrum, cache: Cache): BlockTimes {
  let tip: Promise<number> | undefined;
  const timestamps = new Map<number, Promise<number>>();
  return (height) => {
    let promise = timestamps.get(height);
    if (!promise) {
      promise = (async () => {
        let hex = await cache.getHeader(height);
        if (hex === undefined) {
          hex = await electrum.header(height);
          tip ??= electrum.tipHeight();
          if ((await tip) - height >= HEADER_CACHE_DEPTH) await cache.putHeader(height, hex);
        }
        return Buffer.from(hex, 'hex').readUInt32LE(68);
      })();
      timestamps.set(height, promise);
    }
    return promise;
  };
}

/** Run `fn` over `items` with at most `limit` calls in flight, keeping result order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Confirmed transactions in chain order, then unconfirmed ones. */
function chainOrder(a: { txid: string; height: number }, b: { txid: string; height: number }): number {
  const rank = (height: number) => (height > 0 ? height : Number.MAX_SAFE_INTEGER);
  return rank(a.height) - rank(b.height) || a.txid.localeCompare(b.txid);
}

/** Those of `transactions` whose block has a timestamp before `cutoff` (unix seconds). */
export async function beforeCutoff<T extends { height: number }>(transactions: readonly T[], blockTime: BlockTimes, cutoff: number): Promise<T[]> {
  const kept: T[] = [];
  for (const transaction of transactions) {
    if (transaction.height > 0 && (await blockTime(transaction.height)) < cutoff) kept.push(transaction);
  }
  return kept;
}

const sameBlock = (a: { height: number }, b: { height: number }) => a.height === b.height || (a.height <= 0 && b.height <= 0);

/**
 * Put transactions of the same block (or all unconfirmed ones) in the order they
 * spend each other: a transaction comes after every listed transaction of its block
 * that it spends from. The order is otherwise kept.
 */
export function spendingOrder(contexts: readonly TxContext[]): TxContext[] {
  const result: TxContext[] = [];
  const placed = new Set<string>();
  const byTxid = new Map(contexts.map((ctx) => [ctx.txid, ctx]));
  const place = (ctx: TxContext, visiting: Set<string>) => {
    if (placed.has(ctx.txid) || visiting.has(ctx.txid)) return;
    visiting.add(ctx.txid);
    for (const input of ctx.inputs) {
      const parent = byTxid.get(input.outpointTxid);
      if (parent && parent.height === ctx.height) place(parent, visiting);
    }
    placed.add(ctx.txid);
    result.push(ctx);
  };
  for (const ctx of contexts) place(ctx, new Set());
  return result;
}

/**
 * Find every transaction that touches an address of the given xpubs and yield it
 * together with its resolved inputs, in chain order.
 */
export async function* scanTransactions(
  entries: readonly XpubEntry[],
  electrum: Electrum,
  blockTime: BlockTimes,
  { transaction }: TxSource,
  options: ScanOptions,
  stats: ScanStats,
): AsyncGenerator<TxContext, ScanStats> {
  const log = options.log ?? (() => {});
  const owners = new Map<string, Owner>();
  const heights = new Map<string, number>();
  const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(0)} s`;
  const started = Date.now();

  // 1. Walk each derivation chain until the wallet's gap limit of consecutive unused addresses (or to its end, if it has one).
  for (const entry of entries) {
    let deriver;
    try {
      deriver = createDeriver(entry);
    } catch (error) {
      throw new Error(`wallet ${entry.walletName}: ${error instanceof Error ? error.message : error}`);
    }
    for (const chain of deriver.chains) {
      let unused = 0;
      const count = deriver.count ?? Infinity;
      const gapLimit = entry.gapLimit ?? options.gapLimit;
      for (let start = 0; unused < gapLimit && start < count; start += gapLimit) {
        const batch = Array.from({ length: Math.min(gapLimit, count - start) }, (_, i) => deriver.derive(chain, start + i));
        const histories = await mapLimit(batch, options.concurrency, (derived) => electrum.history(derived.address));
        batch.forEach((derived, i) => {
          const history = histories[i]!;
          stats.addressesChecked++;
          owners.set(binToHex(derived.lockingBytecode), {
            wallet: entry.walletName,
            chain,
            index: derived.index,
            address: derived.address,
          });
          if (history.length === 0) {
            unused++;
            return;
          }
          unused = 0;
          stats.addressesUsed++;
          for (const { txid, height } of history) heights.set(txid, height);
        });
      }
      log(`${entry.walletName} chain ${chain}: scanned`);
    }
  }
  // 2. Put them in chain order and leave out what is past the cutoff.
  let ordered = [...heights].map(([txid, height]) => ({ txid, height })).sort(chainOrder);
  if (options.cutoff !== undefined) {
    const all = ordered.length;
    ordered = await beforeCutoff(ordered, blockTime, options.cutoff);
    log(`cutoff ${new Date(options.cutoff * 1000).toISOString()}: ${all - ordered.length} later transactions left out`);
  }
  stats.transactions = ordered.length;
  log(`${stats.addressesUsed} used addresses, ${ordered.length} transactions (addresses took ${seconds(started)})`);
  const processing = Date.now();

  // 3. Resolve and yield in chain order, loading a window of transactions ahead.
  const load = async ({ txid, height }: { txid: string; height: number }): Promise<TxContext> => {
    const tx = await transaction(txid);
    const parentIds = [...new Set(tx.inputs.map((input) => binToHex(input.outpointTransactionHash)))].filter(
      (id) => !/^0+$/.test(id),
    );
    const parents = new Map<string, TransactionBCH>();
    await Promise.all(parentIds.map(async (id) => parents.set(id, await transaction(id))));
    const block = height > 0 ? { height, timestamp: await blockTime(height) } : null;
    return buildContext(txid, tx, block, parents, owners);
  };
  for (let start = 0; start < ordered.length; ) {
    // Transactions of one block stay together so that they can be put in spending order.
    let end = Math.min(start + options.concurrency, ordered.length);
    while (end < ordered.length && sameBlock(ordered[end]!, ordered[end - 1]!)) end++;
    const window = ordered.slice(start, end);
    // Parents are fetched in parallel per transaction, so keep the outer fan-out small.
    const contexts = await mapLimit(window, Math.max(1, Math.floor(options.concurrency / 2)), load);
    yield* spendingOrder(contexts);
    start = end;
    log(`processed ${end}/${ordered.length} transactions`);
  }
  log(`transactions took ${seconds(processing)}`);
  return stats;
}
