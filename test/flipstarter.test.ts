import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { anyHedge, bchTransfers, cashShuffle, flipstarter, unaccounted } from '../src/patterns/index.ts';
import { dropClaimed, groupTiers, matchTiers } from '../src/tiers.ts';
import type { ChainAccess, Owner, Row } from '../src/types.ts';

// Made-up transactions: a campaign paid out from four pledges, one or two of them from the wallet.
const address = (byte: string) => hexToBin(`76a914${byte.repeat(20)}88ac`);
const owners = new Map<string, Owner>(
  ['11', '12'].map((byte, index) => [binToHex(address(byte)), { wallet: 'w', chain: 0, index, address: 'bitcoincash:made-up' }]),
);
const out = (sats: bigint, to = 'ee'): Output => ({ lockingBytecode: address(to), valueSatoshis: sats });
const FUND = 'f0'.repeat(32);
const chain = {} as ChainAccess;
/** An input script: a 65-byte signature ending in the signing type, and a public key. */
const signed = (type: number) => Uint8Array.from([0x41, ...new Uint8Array(64).fill(7), type, 0x21, ...new Uint8Array(33).fill(2)]);
const PLEDGE = 0xc1;
const ORDINARY = 0x41;

function context(coins: Output[], outputs: Output[], types = coins.map(() => PLEDGE)) {
  const fundTx: TransactionBCH = { version: 1, locktime: 0, inputs: [], outputs: coins };
  const tx: TransactionBCH = {
    version: 2,
    locktime: 0,
    inputs: coins.map((_, vout) => ({ outpointTransactionHash: hexToBin(FUND), outpointIndex: vout, sequenceNumber: 0, unlockingBytecode: signed(types[vout]!) })),
    outputs,
  };
  return buildContext('a0'.repeat(32), tx, { height: 650000, timestamp: 1600000000 }, new Map([[FUND, fundTx]]), owners);
}

const pledges = [out(3000000n, 'a1'), out(1000000n, '11'), out(5000000n, 'a3'), out(1001000n, 'a4')];

test('a Flipstarter payout is one row with what the wallet pledged', async () => {
  assert.deepEqual(await flipstarter.match(context(pledges, [out(10000000n, 'b1')]), chain), [
    {
      txid: 'a0'.repeat(32),
      height: 650000,
      timestamp: '2020-09-13T12:26:40.000Z',
      wallet_name: 'w',
      pledges: 4,
      raised_bch: '0.10000000',
      wallet_pledges: 1,
      pledged_bch: '0.01000000',
      bch_delta: '-0.01000000',
      tx_fee_bch: '0.00001000',
    },
  ]);
});

test('Flipstarter: two pledges of the wallet, several recipients, the wallet among them', async () => {
  const two = [pledges[0]!, pledges[1]!, out(2000000n, '12'), pledges[3]!];
  const [row] = await flipstarter.match(context(two, [out(6000000n, 'b1'), out(1000000n, '11')]), chain);
  assert.equal(row?.wallet_pledges, 2);
  assert.equal(row?.pledged_bch, '0.03000000');
  assert.equal(row?.raised_bch, '0.07000000');
  assert.equal(row?.bch_delta, '-0.02000000');
});

test('transactions that are not signed like pledges throughout, or not pledged to by the wallet, are left alone', async () => {
  const payout = [out(10000000n, 'b1')];
  assert.deepEqual(await flipstarter.match(context(pledges, payout, [PLEDGE, PLEDGE, ORDINARY, PLEDGE]), chain), []);
  assert.deepEqual(await flipstarter.match(context(pledges, payout, pledges.map(() => ORDINARY)), chain), []);
  // The wallet only receives the payout.
  const others = [pledges[0]!, out(1000000n, 'a2'), pledges[2]!, pledges[3]!];
  assert.deepEqual(await flipstarter.match(context(others, [out(10000000n, '11')]), chain), []);
});

test('a Flipstarter payout is not also reported as transfer or unaccounted', async () => {
  const patterns = [flipstarter, bchTransfers, unaccounted];
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  await matchTiers(groupTiers(patterns), context(pledges, [out(10000000n, 'b1')]), chain, rows);
  dropClaimed(patterns, rows);
  assert.deepEqual([...rows].map(([name, list]) => [name, list.length]), [['flipstarter', 1], ['bch-transfers', 0], ['unaccounted', 0]]);
});

test('patterns that go by shape alone come after those that recognise a contract', () => {
  // E.g. an AnyHedge funding transaction is signed like a Flipstarter payout; AnyHedge has to win.
  assert.ok((anyHedge.tier ?? 0) < (flipstarter.tier ?? 0));
  assert.ok((anyHedge.tier ?? 0) < (cashShuffle.tier ?? 0));
  assert.ok((flipstarter.tier ?? 0) < (bchTransfers.tier ?? 0));
  assert.ok((cashShuffle.tier ?? 0) < (bchTransfers.tier ?? 0));
});
