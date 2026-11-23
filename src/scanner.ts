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

/**
 * Find every transaction that touches an address of the given xpubs and yield it
 * together with its resolved inputs, in chain order.
 */
export async function* scanTransactions(
  entries: readonly XpubEntry[],
  electrum: Electrum,
  cache: Cache,
  { transaction }: TxSource,
  options: ScanOptions,
  stats: ScanStats,
): AsyncGenerator<TxContext, ScanStats> {
  const log = options.log ?? (() => {});
  const owners = new Map<string, Owner>();
  const heights = new Map<string, number>();

  // 1. Walk each derivation chain until `gapLimit` consecutive unused addresses.
  for (const entry of entries) {
    const deriver = createDeriver(entry);
    for (const chain of deriver.chains) {
      let unused = 0;
      for (let start = 0; unused < options.gapLimit; start += options.gapLimit) {
        const batch = Array.from({ length: options.gapLimit }, (_, i) => deriver.derive(chain, start + i));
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
  stats.transactions = heights.size;
  log(`${stats.addressesUsed} used addresses, ${heights.size} transactions`);

  // 2. Block times, from the headers.
  const tip = await electrum.tipHeight();
  const timestamps = new Map<number, Promise<number>>();
  const timestamp = (height: number): Promise<number> => {
    let promise = timestamps.get(height);
    if (!promise) {
      promise = (async () => {
        let hex = await cache.getHeader(height);
        if (hex === undefined) {
          hex = await electrum.header(height);
          if (tip - height >= HEADER_CACHE_DEPTH) await cache.putHeader(height, hex);
        }
        return Buffer.from(hex, 'hex').readUInt32LE(68);
      })();
      timestamps.set(height, promise);
    }
    return promise;
  };

  // 3. Resolve and yield in chain order, loading a window of transactions ahead.
  const ordered = [...heights].map(([txid, height]) => ({ txid, height })).sort(chainOrder);
  const load = async ({ txid, height }: { txid: string; height: number }): Promise<TxContext> => {
    const tx = await transaction(txid);
    const parentIds = [...new Set(tx.inputs.map((input) => binToHex(input.outpointTransactionHash)))].filter(
      (id) => !/^0+$/.test(id),
    );
    const parents = new Map<string, TransactionBCH>();
    await Promise.all(parentIds.map(async (id) => parents.set(id, await transaction(id))));
    const block = height > 0 ? { height, timestamp: await timestamp(height) } : null;
    return buildContext(txid, tx, block, parents, owners);
  };
  for (let start = 0; start < ordered.length; start += options.concurrency) {
    const window = ordered.slice(start, start + options.concurrency);
    // Parents are fetched in parallel per transaction, so keep the outer fan-out small.
    const contexts = await mapLimit(window, Math.max(1, Math.floor(options.concurrency / 2)), load);
    yield* contexts;
    log(`processed ${Math.min(start + window.length, ordered.length)}/${ordered.length} transactions`);
  }
  return stats;
}
