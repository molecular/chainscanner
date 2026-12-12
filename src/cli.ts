import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { patterns, scan, writeCsv } from './index.ts';

const USAGE = `Usage: node src/cli.ts [--config <path>] [--cutoff <date>] [--refresh-frozen]

  --config <path>  Config file to use (default: config.ts next to package.json).
                   Relative paths inside it are relative to the config file.
  --cutoff <date>  Only report what happened before this date (00:00 UTC), e.g. 2026-01-01.
                   Overrides cutoffDate of the config file.
  --refresh-frozen Ask the server about frozen wallets too (see README), and keep the new answer.
  --help           Show this help.`;

const log = (message: string) => console.error(message);

try {
  const { values } = parseArgs({
    options: { config: { type: 'string' }, cutoff: { type: 'string' }, 'refresh-frozen': { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(USAGE);
  } else {
    const config = await loadConfig(values.config ?? fileURLToPath(new URL('../config.ts', import.meta.url)));
    if (values.cutoff !== undefined) config.cutoffDate = values.cutoff;
    const { rows, stats } = await scan(config, { log, refreshFrozen: values['refresh-frozen'] === true });
    for (const pattern of patterns) {
      const patternRows = rows.get(pattern.name) ?? [];
      const path = await writeCsv(config.outDir, pattern.name, pattern.columns, patternRows);
      log(`${path}: ${patternRows.length} row(s)`);
    }
    log(
      `addresses checked: ${stats.addressesChecked}, used: ${stats.addressesUsed}; ` +
        `raw transactions fetched: ${stats.txFetched}, from cache: ${stats.txFromCache}`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
