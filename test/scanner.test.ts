import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spendingOrder } from '../src/scanner.ts';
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
