import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';

test('config paths are relative to the config file, wherever it is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chainscanner-config-'));
  try {
    const file = join(dir, 'config.ts');
    await writeFile(
      file,
      `const config: { [key: string]: unknown } = {
        server: { host: 'example.org', port: 50002, encrypted: true },
        xpubsFile: 'xpubs.csv', outDir: '../elsewhere/out', cacheDir: '/abs/cache', gapLimit: 20, concurrency: 8,
      };
      export default config;`,
    );
    const config = await loadConfig(file);
    assert.equal(config.xpubsFile, join(dir, 'xpubs.csv'));
    assert.equal(config.outDir, join(dir, '..', 'elsewhere', 'out'));
    assert.equal(config.cacheDir, '/abs/cache');
    assert.equal(config.server.host, 'example.org');
    assert.equal(config.gapLimit, 20);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('a missing config file is reported clearly', async () => {
  await assert.rejects(loadConfig('/nonexistent/config.ts'), /config file not found: \/nonexistent\/config\.ts/);
});
