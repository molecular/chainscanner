import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toCsv } from '../src/csv.ts';

test('csv quoting and column order', () => {
  const csv = toCsv(['a', 'b', 'c'], [
    { c: 3n, a: 'plain', b: 'has,comma' },
    { a: 'say "hi"', b: null, c: 'two\nlines' },
  ]);
  assert.equal(csv, 'a,b,c\nplain,"has,comma",3\n"say ""hi""",,"two\nlines"\n');
});

test('no rows still yields the header', () => {
  assert.equal(toCsv(['a', 'b'], []), 'a,b\n');
});

test('satoshis are written as exact BCH decimals', async () => {
  const { bch } = await import('../src/patterns/util.ts');
  assert.equal(bch(0n), '0.00000000');
  assert.equal(bch(327n), '0.00000327');
  assert.equal(bch(100000000n), '1.00000000');
  assert.equal(bch(-150000001n), '-1.50000001');
  assert.equal(bch(2100000000000000n), '21000000.00000000');
  assert.equal(bch(null), null);
});
