import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Config } from './types.ts';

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
  const dir = dirname(file);
  return {
    ...config,
    xpubsFile: resolve(dir, config.xpubsFile),
    outDir: resolve(dir, config.outDir),
    cacheDir: resolve(dir, config.cacheDir),
  };
}
