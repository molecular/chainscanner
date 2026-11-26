import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig, parseCutoff } from '../src/config.ts';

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

test('cutoff date: a date is 00:00 UTC, a time needs an offset, anything else is refused', () => {
  assert.equal(parseCutoff('2026-01-01'), Date.UTC(2026, 0, 1) / 1000);
  assert.equal(parseCutoff('2026-01-01T00:00:00+01:00'), Date.UTC(2025, 11, 31, 23) / 1000);
  assert.equal(parseCutoff('2026-01-01T00:00Z'), Date.UTC(2026, 0, 1) / 1000);
  for (const text of ['', '2026', '01.01.2026', '2026-01-01T00:00:00', '2026-13-01', 'tomorrow']) {
    assert.throws(() => parseCutoff(text), /cutoff date/, text);
  }
});
