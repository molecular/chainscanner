import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { cashAddress } from '../src/derive.ts';
import { createWalletAddresses, legacyAddress, tokenAddress } from '../src/patterns/wallet-addresses.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// Made-up data: public key hashes of repeated bytes.
const script = (byte: string) => `76a914${byte.repeat(20)}88ac`;
const address = (byte: string) => cashAddress(hexToBin(script(byte)));
const owner = (byte: string, wallet: string, chain: number, index: number): [string, Owner] => [script(byte), { wallet, chain, index, address: address(byte) }];
const owners = new Map<string, Owner>([owner('a1', 'alice', 0, 0), owner('a2', 'alice', 1, 5), owner('a3', 'alice', 0, 7), owner('b1', 'bob', 0, 2)]);
const chain = {} as ChainAccess;
const id = (byte: string) => byte.repeat(32);
const pays = (to: string, sats: bigint): Output => ({ lockingBytecode: hexToBin(script(to)), valueSatoshis: sats });

function context(txid: string, spends: string[], outputs: Output[], height: number | null = 100) {
  const parents = new Map<string, TransactionBCH>();
  const inputs = spends.map((spender, i) => {
    const parent = id(`f${i}`);
    parents.set(parent, { version: 2, locktime: 0, inputs: [], outputs: [pays(spender, 10000n)] });
    return { outpointTransactionHash: hexToBin(parent), outpointIndex: 0, sequenceNumber: 0, unlockingBytecode: new Uint8Array() };
  });
  const tx: TransactionBCH = { version: 2, locktime: 0, inputs, outputs };
  return buildContext(id(txid), tx, height === null ? null : { height, timestamp: 1700000000 }, parents, owners);
}

test('legacyAddress: the known pair of the all-zero public key hash', () => {
  assert.equal(legacyAddress(address('00')), '1111111111111111111114oLvT2');
});

test('tokenAddress: same key, token-aware form, and back to the same legacy address', () => {
  const token = tokenAddress(address('a1'));
  assert.match(token, /^bitcoincash:z/);
  assert.equal(legacyAddress(token), legacyAddress(address('a1')));
});

test('wallet-addresses: every used address once, sorted by wallet, chain and index', async () => {
  const pattern = createWalletAddresses();
  assert.deepEqual(await pattern.match(context('01', ['b1'], [pays('a2', 5000n), pays('c1', 4800n)]), chain), []);
  await pattern.match(context('02', ['a2'], [pays('a1', 4800n)]), chain);
  const rows = await pattern.finish!(new Map(), chain);
  assert.deepEqual(
    rows.map((row) => [row.wallet_name, row.chain, row.index, row.address]),
    [
      ['alice', 0, 0, address('a1')],
      ['alice', 1, 5, address('a2')],
      ['bob', 0, 2, address('b1')],
    ],
  );
  assert.ok(rows.every((row) => String(row.legacy_address).startsWith('1')));
  assert.ok(rows.every((row) => String(row.token_address).startsWith('bitcoincash:z')));
});

test('wallet-addresses: an unconfirmed transaction does not make an address used', async () => {
  const pattern = createWalletAddresses();
  await pattern.match(context('01', ['c1'], [pays('a3', 9800n)], null), chain);
  assert.deepEqual(await pattern.finish!(new Map(), chain), []);
});
