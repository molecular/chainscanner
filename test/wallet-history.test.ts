import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { bchTransfers, unaccounted, walletHistory } from '../src/patterns/index.ts';
import { dropClaimed, groupTiers, matchTiers } from '../src/tiers.ts';
import type { ChainAccess, Owner, Row } from '../src/types.ts';

// Made-up data: two scanned wallets and an address that belongs to nobody we know.
const script = (byte: string) => `76a914${byte.repeat(20)}88ac`;
const owners = new Map<string, Owner>([
  [script('a1'), { wallet: 'alice', chain: 0, index: 0, address: 'a' }],
  [script('a2'), { wallet: 'alice', chain: 1, index: 3, address: 'a-change' }],
  [script('b1'), { wallet: 'bob', chain: 0, index: 0, address: 'b' }],
]);
const ALICE = 'a1';
const BOB = 'b1';
const STRANGER = 'c1';
const chain = {} as ChainAccess;
const id = (byte: string) => byte.repeat(32);
const pays = (to: string, sats: bigint): Output => ({ lockingBytecode: hexToBin(script(to)), valueSatoshis: sats });

/** A transaction in block 100 that spends one coin per entry of `spends` and creates `outputs`. */
function context(spends: [owner: string, sats: bigint][], outputs: Output[], height: number | null = 100) {
  const parents = new Map<string, TransactionBCH>();
  const inputs = spends.map(([owner, sats], i) => {
    const parent = id(`f${i}`);
    parents.set(parent, { version: 2, locktime: 0, inputs: [], outputs: [pays(owner, sats)] });
    return { outpointTransactionHash: hexToBin(parent), outpointIndex: 0, sequenceNumber: 0, unlockingBytecode: new Uint8Array() };
  });
  const tx: TransactionBCH = { version: 2, locktime: 0, inputs, outputs };
  const block = height === null ? null : { height, timestamp: 1700000000 };
  return buildContext(id('01'), tx, block, parents, owners);
}

const rows = async (ctx: ReturnType<typeof context>) =>
  (await walletHistory.match(ctx, chain)).map((row) => [row.wallet_name, row.bch_delta, row.tx_fee_bch, row.owns_all_inputs]);

test('wallet-history: a payment to someone else includes the fee, and the fee is listed', async () => {
  const ctx = context([[ALICE, 10000n]], [pays(STRANGER, 6000n), pays(ALICE, 3800n)]);
  assert.deepEqual(await rows(ctx), [['alice', '-0.00006200', '0.00000200', 'true']]);
});

test('wallet-history: a receipt lists the fee the sender paid', async () => {
  const ctx = context([[STRANGER, 10000n]], [pays(ALICE, 6000n), pays(STRANGER, 3800n)]);
  assert.deepEqual(await rows(ctx), [['alice', '0.00006000', '0.00000200', 'false']]);
});

test('wallet-history: one wallet pays another: a row for each, only the payer owns all inputs', async () => {
  const ctx = context([[ALICE, 10000n]], [pays(BOB, 6000n), pays(ALICE, 3800n)]);
  assert.deepEqual(await rows(ctx), [
    ['alice', '-0.00006200', '0.00000200', 'true'],
    ['bob', '0.00006000', '0.00000200', 'false'],
  ]);
});

test('wallet-history: two wallets pay together: the whole fee on both rows, neither owns all inputs', async () => {
  const ctx = context(
    [
      [ALICE, 10000n],
      [BOB, 5000n],
    ],
    [pays(STRANGER, 14800n)],
  );
  assert.deepEqual(await rows(ctx), [
    ['alice', '-0.00010000', '0.00000200', 'false'],
    ['bob', '-0.00005000', '0.00000200', 'false'],
  ]);
});

test('wallet-history: a wallet that pays together with a stranger gets the whole fee, marked as not paid alone', async () => {
  const ctx = context(
    [
      [ALICE, 10000n],
      [STRANGER, 5000n],
    ],
    [pays(STRANGER, 14800n)],
  );
  assert.deepEqual(await rows(ctx), [['alice', '-0.00010000', '0.00000200', 'false']]);
});

test('wallet-history: a transaction that leaves the balance unchanged is listed with 0', async () => {
  const ctx = context(
    [
      [ALICE, 10000n],
      [STRANGER, 5000n],
    ],
    [pays(ALICE, 10000n), pays(STRANGER, 4800n)],
  );
  assert.deepEqual(await rows(ctx), [['alice', '0.00000000', '0.00000200', 'false']]);
});

test('wallet-history: newly mined coins have no fee', async () => {
  const ctx = context([], [pays(ALICE, 625000000n)]);
  assert.deepEqual(await rows(ctx), [['alice', '6.25000000', null, 'false']]);
});

test('wallet-history: an unconfirmed transaction is left out', async () => {
  const ctx = context([[ALICE, 10000n]], [pays(STRANGER, 9800n)], null);
  assert.deepEqual(await rows(ctx), []);
});

test('wallet-history: its rows account for nothing', async () => {
  const patterns = [bchTransfers, unaccounted, walletHistory];
  const all = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  await matchTiers(groupTiers(patterns), context([[ALICE, 10000n]], [pays(STRANGER, 9800n)]), chain, all);
  dropClaimed(patterns, all);
  assert.equal(all.get('wallet-history')!.length, 1);
  assert.equal(all.get('bch-transfers')!.length, 1);
  // Without a pattern that accounts for it, the transaction is still reported as unaccounted.
  const few = [unaccounted, walletHistory];
  const left = new Map<string, Row[]>(few.map((pattern) => [pattern.name, []]));
  await matchTiers(groupTiers(few), context([[ALICE, 10000n]], [pays(STRANGER, 9800n)]), chain, left);
  dropClaimed(few, left);
  assert.equal(left.get('unaccounted')!.length, 1);
});

test('wallet-history: the own addresses of the wallet that are paid to, each once, in output order', async () => {
  const ctx = context([[STRANGER, 10000n]], [pays('a2', 1000n), pays(STRANGER, 2000n), pays(ALICE, 3000n), pays('a2', 3800n)]);
  const [row] = await walletHistory.match(ctx, chain);
  assert.equal(row!.received_at, 'a-change a');
});

test('wallet-history: a wallet that only spends has no receiving address', async () => {
  const ctx = context([[ALICE, 10000n]], [pays(STRANGER, 9800n)]);
  const [row] = await walletHistory.match(ctx, chain);
  assert.equal(row!.received_at, '');
});
