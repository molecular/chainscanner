import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beforeCutoff, spendingOrder } from '../src/scanner.ts';
import { dropFromCutoff } from '../src/tiers.ts';
import type { Row } from '../src/types.ts';
import type { TxContext } from '../src/types.ts';

const tx = (txid: string, height: number | null, spends: string[] = []): TxContext =>
  ({ txid, height, inputs: spends.map((outpointTxid, index) => ({ index, outpointTxid, outpointIndex: 0 })) }) as TxContext;

test('transactions of one block are put in the order they spend each other', () => {
  const ordered = spendingOrder([
    tx('a', 10, ['c']),
    tx('b', 10),
    tx('c', 10, ['d']),
    tx('d', 10, ['x']),
    tx('e', 11, ['a']),
    tx('f', 11),
  ]);
  assert.deepEqual(
    ordered.map((ctx) => ctx.txid),
    ['d', 'c', 'a', 'b', 'e', 'f'],
  );
});

test('spending order: other blocks are left alone, unconfirmed transactions are ordered too', () => {
  assert.deepEqual(
    spendingOrder([tx('b', 10, ['a']), tx('a', 9)]).map((ctx) => ctx.txid),
    ['b', 'a'],
  );
  assert.deepEqual(
    spendingOrder([tx('n', null, ['m']), tx('m', null)]).map((ctx) => ctx.txid),
    ['m', 'n'],
  );
});

test('cutoff: transactions in blocks from the cutoff time on, and unconfirmed ones, are left out', async () => {
  // Block times need not rise with the height.
  const times = new Map([[10, 1000], [11, 2000], [12, 1990], [13, 2500]]);
  const kept = await beforeCutoff(
    [{ txid: 'a', height: 10 }, { txid: 'b', height: 11 }, { txid: 'c', height: 12 }, { txid: 'd', height: 13 }, { txid: 'e', height: 0 }, { txid: 'f', height: -1 }],
    async (height) => times.get(height)!,
    2000,
  );
  assert.deepEqual(kept.map((tx) => tx.txid), ['a', 'c']);
});

test('cutoff: rows of later events and rows without a time are dropped', () => {
  const at = (seconds: number | null): Row => ({ txid: 'x', timestamp: seconds === null ? null : new Date(seconds * 1000).toISOString() });
  const rows = new Map<string, Row[]>([
    ['one', [at(1999), at(2000), at(null), at(5)]],
    ['two', []],
  ]);
  dropFromCutoff(rows, 2000);
  assert.deepEqual(rows.get('one'), [at(1999), at(5)]);
  assert.deepEqual(rows.get('two'), []);
});
