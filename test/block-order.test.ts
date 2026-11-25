import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { bchTransfers, unaccounted } from '../src/patterns/index.ts';
import { SECONDS_PER_STEP, createBlockOrder } from '../src/patterns/block-order.ts';
import { dropClaimed, groupTiers, matchTiers } from '../src/tiers.ts';
import type { ChainAccess, Owner, Row } from '../src/types.ts';

const A = hexToBin(`76a914${'a1'.repeat(20)}88ac`);
const owners = new Map<string, Owner>([[`76a914${'a1'.repeat(20)}88ac`, { wallet: 'alice', chain: 0, index: 0, address: 'a' }]]);
const chain = {} as ChainAccess;
const id = (byte: string) => byte.repeat(32);
const pays = (sats: bigint): Output => ({ lockingBytecode: A, valueSatoshis: sats });

/** A transaction `txid` in block `height` that spends output 0 of each of `parents` and pays the wallet. */
function context(txid: string, height: number | null, parents: string[]) {
  const parent: TransactionBCH = { version: 2, locktime: 0, inputs: [], outputs: [pays(10000n)] };
  const tx: TransactionBCH = {
    version: 2,
    locktime: 0,
    inputs: parents.map((p) => ({
      outpointTransactionHash: hexToBin(p),
      outpointIndex: 0,
      sequenceNumber: 0,
      unlockingBytecode: new Uint8Array(),
    })),
    outputs: [pays(9000n)],
  };
  const block = height === null ? null : { height, timestamp: 1700000000 + height };
  return buildContext(txid, tx, block, new Map(parents.map((p) => [p, parent])), owners);
}

const run = async (contexts: ReturnType<typeof context>[], warnings: string[] = []) => {
  const pattern = createBlockOrder();
  for (const ctx of contexts) assert.deepEqual(await pattern.match(ctx, chain), []);
  const rows = await pattern.finish!(new Map(), { warn: (message: string) => void warnings.push(message) } as ChainAccess);
  return rows.map((row) => [row.txid, row.step, row.delta_seconds]);
};

test('block-order: a transaction that spends from another one of its block comes a step later', async () => {
  const rows = await run([context(id('01'), 100, [id('f0')]), context(id('02'), 100, [id('01')]), context(id('03'), 100, [id('02')])]);
  assert.deepEqual(rows, [
    [id('02'), 1, SECONDS_PER_STEP],
    [id('03'), 2, 2 * SECONDS_PER_STEP],
  ]);
});

test('block-order: the longest chain counts, and unrelated transactions keep the block time', async () => {
  const rows = await run([
    context(id('01'), 100, [id('f0')]),
    context(id('02'), 100, [id('01')]),
    context(id('03'), 100, [id('f1')]), // unrelated
    context(id('04'), 100, [id('01'), id('02')]), // after both: step 2
    context(id('05'), 100, [id('01')]), // a second child of 01
  ]);
  assert.deepEqual(rows, [
    [id('02'), 1, SECONDS_PER_STEP],
    [id('04'), 2, 2 * SECONDS_PER_STEP],
    [id('05'), 1, SECONDS_PER_STEP],
  ]);
});

test('block-order: a parent in an earlier block or an unconfirmed transaction needs no row', async () => {
  const rows = await run([
    context(id('01'), 100, [id('f0')]),
    context(id('02'), 101, [id('01')]), // parent is in the block before
    context(id('03'), null, [id('02')]),
    context(id('04'), null, [id('03')]),
  ]);
  assert.deepEqual(rows, []);
});

test('block-order: steps move closer together when the next block follows soon', async () => {
  // Block times are 1700000000 + height: the next wallet block is 7 seconds later, so 3 steps get 2 seconds each.
  const close = [
    context(id('01'), 100, [id('f0')]),
    context(id('02'), 100, [id('01')]),
    context(id('03'), 100, [id('02')]),
    context(id('04'), 100, [id('03')]),
    context(id('05'), 107, [id('04')]),
  ];
  assert.deepEqual(await run(close), [
    [id('02'), 1, 2],
    [id('03'), 2, 4],
    [id('04'), 3, 6],
  ]);
  // No room at all: a second per step, and a warning.
  const warnings: string[] = [];
  const none = [context(id('01'), 100, [id('f0')]), context(id('02'), 100, [id('01')]), context(id('03'), 101, [id('f1')])];
  assert.deepEqual(await run(none, warnings), [[id('02'), 1, 1]]);
  assert.equal(warnings.length, 1);
});

test('block-order: its rows account for nothing', async () => {
  const blockOrder = createBlockOrder();
  const patterns = [bchTransfers, unaccounted, blockOrder];
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  const tiers = groupTiers(patterns);
  // 02 has a block-order row and is a plain transfer that changes the balance.
  for (const ctx of [context(id('01'), 100, [id('f0')]), context(id('02'), 100, [id('01')])]) await matchTiers(tiers, ctx, chain, rows);
  rows.get('block-order')!.push(...(await blockOrder.finish!(rows, chain)));
  dropClaimed(patterns, rows);
  assert.deepEqual(rows.get('block-order')!.map((row) => row.txid), [id('02')]);
  // Later tiers still saw both transactions.
  assert.deepEqual(rows.get('bch-transfers')!.map((row) => row.txid), [id('01'), id('02')]);
});

test('block-order: a transaction only block-order lists stays unaccounted', async () => {
  const blockOrder = createBlockOrder();
  const patterns = [unaccounted, blockOrder];
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  const tiers = groupTiers(patterns);
  for (const ctx of [context(id('01'), 100, [id('f0')]), context(id('02'), 100, [id('01')])]) await matchTiers(tiers, ctx, chain, rows);
  rows.get('block-order')!.push(...(await blockOrder.finish!(rows, chain)));
  dropClaimed(patterns, rows);
  assert.deepEqual(rows.get('unaccounted')!.map((row) => row.txid), [id('01'), id('02')]);
});
