import { Cache } from './cache.ts';
import { connect } from './electrum.ts';
import { patterns as allPatterns } from './patterns/index.ts';
import { createTxSource, emptyStats, scanTransactions } from './scanner.ts';
import type { ScanStats } from './scanner.ts';
import type { Config, Pattern, Row } from './types.ts';
import { loadXpubs } from './xpubs.ts';

export { loadConfig } from './config.ts';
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
  options: { patterns?: readonly Pattern[]; log?: (message: string) => void } = {},
): Promise<ScanResult> {
  const patterns = options.patterns ?? allPatterns;
  const entries = await loadXpubs(config.xpubsFile);
  const cache = await Cache.open(config.cacheDir);
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  const stats = emptyStats();
  const log = options.log ?? (() => {});
  const electrum = await connect(config.server);
  try {
    const transaction = createTxSource(electrum, cache, stats);
    const chain = { transaction, warn: (message: string) => log(`warning: ${message}`) };
    const scanOptions = { gapLimit: config.gapLimit, concurrency: config.concurrency, log };
    for await (const ctx of scanTransactions(entries, electrum, cache, transaction, scanOptions, stats)) {
      for (const pattern of patterns) rows.get(pattern.name)!.push(...(await pattern.match(ctx, chain)));
    }
  } finally {
    await electrum.disconnect();
  }
  return { rows, stats };
}
