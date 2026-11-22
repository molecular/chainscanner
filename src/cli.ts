import { existsSync } from 'node:fs';
import { patterns, scan, writeCsv } from './index.ts';
import type { Config } from './types.ts';

const log = (message: string) => console.error(message);

try {
  const configUrl = new URL('../config.ts', import.meta.url);
  if (!existsSync(configUrl)) throw new Error('config.ts not found: copy config.example.ts to config.ts and adjust it');
  const config = ((await import(configUrl.href)) as { default: Config }).default;
  const { rows, stats } = await scan(config, { log });
  for (const pattern of patterns) {
    const patternRows = rows.get(pattern.name) ?? [];
    const path = await writeCsv(config.outDir, pattern.name, pattern.columns, patternRows);
    log(`${path}: ${patternRows.length} row(s)`);
  }
  log(
    `addresses checked: ${stats.addressesChecked}, used: ${stats.addressesUsed}; ` +
      `raw transactions fetched: ${stats.txFetched}, from cache: ${stats.txFromCache}`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
