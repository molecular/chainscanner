import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { bchTransfers, cashShuffle, unaccounted } from '../src/patterns/index.ts';
import { dropClaimed, groupTiers, matchTiers } from '../src/tiers.ts';
import type { ChainAccess, Owner, Row } from '../src/types.ts';

// Made-up transactions: five players, the wallet is one of them (two of them in one test).
const address = (byte: string) => hexToBin(`76a914${byte.repeat(20)}88ac`);
const owners = new Map<string, Owner>(
  ['11', '12', '13'].map((byte, index) => [binToHex(address(byte)), { wallet: 'w', chain: 0, index, address: 'bitcoincash:made-up' }]),
);
const out = (sats: bigint, to = 'ee'): Output => ({ lockingBytecode: address(to), valueSatoshis: sats });
const FUND = 'f0'.repeat(32);
const chain = {} as ChainAccess;

/** A transaction that spends `coins` (one output of a funding transaction each) and creates `outputs`. */
function context(coins: Output[], outputs: Output[]) {
  const fundTx: TransactionBCH = { version: 1, locktime: 0, inputs: [], outputs: coins };
  const tx: TransactionBCH = {
    version: 1,
    locktime: 0,
    inputs: coins.map((_, vout) => ({ outpointTransactionHash: hexToBin(FUND), outpointIndex: vout, sequenceNumber: 0, unlockingBytecode: new Uint8Array() })),
    outputs,
  };
  return buildContext('a0'.repeat(32), tx, { height: 600000, timestamp: 1570000000 }, new Map([[FUND, fundTx]]), owners);
}

// The smallest coin is 100000: everybody gets 99730 back, the others also their change.
const coins = [out(500000n, '11'), out(100000n, 'a2'), out(250000n, 'a3'), out(100270n, 'a4'), out(800000n, 'a5')];
const shuffled = [out(99730n, 'b1'), out(99730n, '12'), out(99730n, 'b3'), out(99730n, 'b4'), out(99730n, 'b5')];
const change = [out(400000n, '13'), out(150000n, 'c3'), out(270n, 'c4'), out(700000n, 'c5')];

test('a CashShuffle transaction is one row with what the wallet put in and got back', async () => {
  const ctx = context(coins, [...shuffled, ...change]);
  assert.deepEqual(await cashShuffle.match(ctx, chain), [
    {
      txid: 'a0'.repeat(32),
      height: 600000,
      timestamp: '2019-10-02T07:06:40.000Z',
      wallet_name: 'w',
      players: 5,
      shuffled_bch: '0.00099730',
      wallet_inputs: 1,
      wallet_outputs: 2,
      bch_in: '0.00500000',
      bch_out: '0.00499730',
      bch_delta: '-0.00000270',
      tx_fee_bch: '0.00001350',
    },
  ]);
});

test('CashShuffle: change too small to pay out is left to the fee, and outputs come in any order', async () => {
  const withoutDust = [change[1]!, shuffled[3]!, change[0]!, shuffled[0]!, shuffled[1]!, change[3]!, shuffled[2]!, shuffled[4]!];
  const [row] = await cashShuffle.match(context(coins, withoutDust), chain);
  assert.equal(row?.tx_fee_bch, '0.00001620');
  assert.equal(row?.bch_delta, '-0.00000270');
});

test('CashShuffle: a wallet can play with two coins', async () => {
  const two = [coins[0]!, out(100000n, '12'), ...coins.slice(2)];
  const [row] = await cashShuffle.match(context(two, [...shuffled.slice(0, 4), out(99730n, '13'), ...change]), chain);
  assert.equal(row?.wallet_inputs, 2);
  assert.equal(row?.wallet_outputs, 3);
  assert.equal(row?.bch_delta, '-0.00000540');
});

test('transactions that only look similar are not CashShuffle', async () => {
  const none = async (ins: Output[], outs: Output[]) => assert.deepEqual(await cashShuffle.match(context(ins, outs), chain), []);
  // The equal amount is not the smallest coin minus the fee.
  await none(coins, [...shuffled.map((o) => ({ ...o, valueSatoshis: 99000n })), ...change]);
  // One of the equal outputs is missing.
  await none(coins, [...shuffled.slice(0, 4), ...change]);
  // A change output that fits no player's coin.
  await none(coins, [...shuffled, change[0]!, out(150001n, 'c3'), change[3]!]);
  // The same change twice, from one coin.
  await none(coins, [...shuffled, change[0]!, change[1]!, out(150000n, 'c6'), change[3]!]);
  // Only two players.
  await none(coins.slice(0, 2), shuffled.slice(0, 2));
  // An output that is not a plain address.
  await none(coins, [...shuffled, { lockingBytecode: hexToBin(`a914${'dd'.repeat(20)}87`), valueSatoshis: 400000n }]);
  // The wallet is not among the players, it only receives.
  await none([out(500000n, 'a1'), ...coins.slice(1)], [...shuffled, ...change]);
});

test('a CashShuffle transaction is not also reported as transfer or unaccounted', async () => {
  const patterns = [cashShuffle, bchTransfers, unaccounted];
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  await matchTiers(groupTiers(patterns), context(coins, [...shuffled, ...change]), chain, rows);
  dropClaimed(patterns, rows);
  assert.deepEqual([...rows].map(([name, list]) => [name, list.length]), [['cashshuffle', 1], ['bch-transfers', 0], ['unaccounted', 0]]);
});
