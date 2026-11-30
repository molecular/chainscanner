import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { cashFusion } from '../src/patterns/index.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// Made-up transactions.
const wallet = hexToBin(`76a914${'11'.repeat(20)}88ac`);
const stranger = hexToBin(`76a914${'22'.repeat(20)}88ac`);
const owners = new Map<string, Owner>([[binToHex(wallet), { wallet: 'w', chain: 0, index: 0, address: 'bitcoincash:made-up' }]]);
const out = (sats: bigint, lockingBytecode = wallet): Output => ({ lockingBytecode, valueSatoshis: sats });
const marker = out(0n, hexToBin(`6a0446555a0020${'ab'.repeat(32)}`));
const FUND = 'f0'.repeat(32);
const fundTx: TransactionBCH = { version: 1, locktime: 0, inputs: [], outputs: [out(500000n), out(300000n), out(700000n, stranger), out(900000n, stranger)] };
const chain = {} as ChainAccess;

function context(outputs: Output[]) {
  const tx: TransactionBCH = {
    version: 1,
    locktime: 0,
    inputs: [0, 1, 2, 3].map((vout) => ({ outpointTransactionHash: hexToBin(FUND), outpointIndex: vout, sequenceNumber: 0, unlockingBytecode: new Uint8Array() })),
    outputs,
  };
  return buildContext('a0'.repeat(32), tx, { height: 880000, timestamp: 1740000000 }, new Map([[FUND, fundTx]]), owners);
}

test('a CashFusion transaction is one row with what the wallet put in and got back', async () => {
  const ctx = context([marker, out(350000n), out(1000000n, stranger), out(249000n), out(598000n, stranger), out(200000n)]);
  assert.deepEqual(await cashFusion.match(ctx, chain), [
    {
      txid: 'a0'.repeat(32),
      height: 880000,
      timestamp: '2025-02-19T21:20:00.000Z',
      wallet_name: 'w',
      wallet_inputs: 2,
      wallet_outputs: 3,
      bch_in: '0.00800000',
      bch_out: '0.00799000',
      bch_delta: '-0.00001000',
      tx_fee_bch: '0.00003000',
    },
  ]);
});

test('a transaction without the CashFusion marker is left alone', async () => {
  const other = out(0n, hexToBin(`6a0446555a0120${'ab'.repeat(32)}`));
  assert.deepEqual(await cashFusion.match(context([out(799000n), out(1598000n, stranger)]), chain), []);
  assert.deepEqual(await cashFusion.match(context([other, out(799000n), out(1598000n, stranger)]), chain), []);
});
