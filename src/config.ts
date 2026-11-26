import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Config } from './types.ts';

/** The moment a `cutoffDate` stands for, in unix seconds. */
export function parseCutoff(text: string): number {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const withOffset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text);
  const millis = dateOnly || withOffset ? Date.parse(text) : NaN;
  if (Number.isNaN(millis)) {
    throw new Error(`cutoff date "${text}" is not a date (2026-01-01) or a date and time with offset (2026-01-01T00:00:00+01:00)`);
  }
  return Math.floor(millis / 1000);
}

/**
 * Load a config file (a module whose default export is a `Config`). Relative paths
 * in it are taken relative to the config file's directory, so the file can live
 * anywhere and be run from anywhere.
 */
export async function loadConfig(path: string): Promise<Config> {
  const file = resolve(path);
  if (!existsSync(file)) throw new Error(`config file not found: ${file} (copy config.example.ts and adjust it)`);
  const module = (await import(pathToFileURL(file).href)) as { default?: Config };
  const config = module.default;
  if (!config) throw new Error(`${file} has no default export`);
  if (config.cutoffDate !== undefined) parseCutoff(config.cutoffDate);
  const dir = dirname(file);
  return {
    ...config,
    xpubsFile: resolve(dir, config.xpubsFile),
    outDir: resolve(dir, config.outDir),
    cacheDir: resolve(dir, config.cacheDir),
  };
}
