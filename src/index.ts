import { Cache } from './cache.ts';
import { parseCutoff } from './config.ts';
import { connect } from './electrum.ts';
import { patterns as allPatterns } from './patterns/index.ts';
import { createBlockTimes, createTxSource, emptyStats, scanTransactions } from './scanner.ts';
import type { FrozenWallets, ScanStats, ScannedAddress } from './scanner.ts';
import { dropClaimed, dropFromCutoff, groupTiers, matchTiers } from './tiers.ts';
import type { ChainAccess, Config, Pattern, Row } from './types.ts';
import { loadXpubs } from './xpubs.ts';

export { loadConfig, parseCutoff } from './config.ts';
export { toCsv, writeCsv } from './csv.ts';
export { patterns } from './patterns/index.ts';
export type * from './types.ts';
export type { ScanStats } from './scanner.ts';

export interface ScanResult {
  /** Rows per pattern name, in chain order. Every pattern is present, possibly empty. */
  rows: Map<string, Row[]>;
  stats: ScanStats;
}

/** Scan all wallets from the xpubs file and run every transaction through the patterns. */
export async function scan(
  config: Config,
  options: { patterns?: readonly Pattern[]; log?: (message: string) => void; refreshFrozen?: boolean } = {},
): Promise<ScanResult> {
  const patterns = options.patterns ?? allPatterns;
  const entries = await loadXpubs(config.xpubsFile);
  const cache = await Cache.open(config.cacheDir);
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  const tiers = groupTiers(patterns);
  const stats = emptyStats();
  const log = options.log ?? (() => {});
  const cutoff = config.cutoffDate === undefined ? undefined : parseCutoff(config.cutoffDate);
  const electrum = await connect(config.server);
  try {
    const source = createTxSource(electrum, cache, stats);
    const blockTime = createBlockTimes(electrum, cache);
    const chain: ChainAccess = {
      transaction: source.transaction,
      prefetch: source.prefetch,
      async block(txid) {
        const height = await electrum.transactionHeight(txid);
        return height > 0 ? { height, timestamp: await blockTime(height) } : null;
      },
      addressHistory: async (address, fromHeight) => (await electrum.history(address, fromHeight)).map((entry) => entry.txid),
      unspent: (address) => electrum.unspent(address),
      async memo<T>(key: string, compute: () => Promise<T | undefined>) {
        const stored = await cache.getMemo(key);
        if (stored !== undefined) return JSON.parse(stored) as T;
        const value = await compute();
        if (value !== undefined) await cache.putMemo(key, JSON.stringify(value));
        return value;
      },
      warn: (message) => log(`warning: ${message}`),
    };
    const frozen: FrozenWallets = {
      async load(key) {
        const stored = await cache.getWallet(key);
        return stored === undefined ? undefined : (JSON.parse(stored) as ScannedAddress[]);
      },
      store: (key, addresses) => cache.putWallet(key, JSON.stringify(addresses)),
    };
    const scanOptions = { gapLimit: config.gapLimit, concurrency: config.concurrency, cutoff, log, frozen, refreshFrozen: options.refreshFrozen };
    for await (const ctx of scanTransactions(entries, electrum, blockTime, source, scanOptions, stats)) {
      await matchTiers(tiers, ctx, chain, rows);
    }
    for (const pattern of patterns) {
      if (!pattern.finish) continue;
      // One by one: a spread of this many rows (every used address) overflows the call stack.
      const own = rows.get(pattern.name)!;
      for (const row of await pattern.finish(rows, chain)) own.push(row);
    }
  } finally {
    await electrum.disconnect();
  }
  if (cutoff !== undefined) dropFromCutoff(rows, cutoff);
  dropClaimed(patterns, rows);
  return { rows, stats };
}
