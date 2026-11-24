import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, encodeDataPush, encodeLockingBytecodeP2sh20, hash160, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { SUPPLY_CODE, supplyAuthority, tokenIssuance } from '../src/patterns/token-issuance.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// A made-up token whose supply is guarded by a made-up authority NFT.
const TOKEN = 'c4'.repeat(32);
const AUTHORITY = `01${'ab'.repeat(30)}ff`;
const reversed = (hex: string) => binToHex(hexToBin(hex).reverse());
const REDEEM = `20${reversed(AUTHORITY)}${SUPPLY_CODE}`;
const SUPPLY = encodeLockingBytecodeP2sh20(hash160(hexToBin(REDEEM)));
const spend = hexToBin('51' + binToHex(encodeDataPush(hexToBin(REDEEM))));
const WALLET = hexToBin(`76a914${'77'.repeat(20)}88ac`);
const OTHER = hexToBin(`76a914${'99'.repeat(20)}88ac`);
const owners = new Map<string, Owner>([[binToHex(WALLET), { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const fungible = (amount: bigint): Output['token'] => ({ category: hexToBin(TOKEN), amount, nft: { capability: 'mutable', commitment: new Uint8Array() } });
const plain = (amount: bigint): Output['token'] => ({ category: hexToBin(TOKEN), amount });
const key: Output['token'] = { category: hexToBin(AUTHORITY), amount: 0n, nft: { capability: 'none', commitment: hexToBin('00') } };
const out = (sats: bigint, lockingBytecode: Uint8Array, token?: Output['token']): Output => ({ lockingBytecode, valueSatoshis: sats, ...(token ? { token } : {}) });
const input = (txid: string, vout: number, unlockingBytecode: Uint8Array = new Uint8Array()) => ({
  outpointTransactionHash: hexToBin(txid),
  outpointIndex: vout,
  sequenceNumber: 0,
  unlockingBytecode,
});
const tx = (inputs: TransactionBCH['inputs'], outputs: Output[]): TransactionBCH => ({ version: 2, locktime: 0, inputs, outputs });
const block = { height: 860000, timestamp: 1722000000 };
const chain = { warn: (message: string) => assert.fail(message) } as unknown as ChainAccess;
const PREVIOUS = 'a0'.repeat(32);
const previous = (keyHolder: Uint8Array) => tx([], [out(1000n, SUPPLY, fungible(1000000n)), out(1000n, keyHolder, key), out(9000n, WALLET)]);
const issue = (outputs: Output[], keyHolder = WALLET) =>
  tokenIssuance.match(
    buildContext('7a'.repeat(32), tx([input(PREVIOUS, 0, spend), input(PREVIOUS, 1), input(PREVIOUS, 2)], outputs), block, new Map([[PREVIOUS, previous(keyHolder)]]), owners),
    chain,
  );

test('supply contract recognised from its spend', () => {
  assert.equal(supplyAuthority(spend), AUTHORITY);
  assert.equal(supplyAuthority(hexToBin('51' + binToHex(encodeDataPush(hexToBin(`20${reversed(AUTHORITY)}51`))))), undefined);
  assert.equal(supplyAuthority(new Uint8Array()), undefined);
});

test('issue: tokens leave the supply, some to the wallet, some to others, some burned', async () => {
  const rows = await issue([out(1000n, SUPPLY, fungible(400000n)), out(1000n, WALLET, key), out(1000n, WALLET, plain(500000n)), out(1000n, OTHER, plain(60000n)), out(3000n, WALLET)]);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...tokenIssuance.columns]);
  const { txid, height, timestamp, other_addresses, ...rest } = rows[0]!;
  assert.match(String(other_addresses), /^bitcoincash:q\w+$/);
  assert.deepEqual(rest, {
    wallet_name: 'w',
    token_category: TOKEN,
    issued_token_amount: 560000n,
    issued_nft_count: 0,
    wallet_token_amount: 500000n,
    wallet_nft_count: 0,
    burned_token_amount: 40000n,
    supply_token_amount: 400000n,
    bch_delta: '-0.00005000',
    tx_fee_bch: '0.00004000',
  });
});

test('someone else issuing to the wallet is not an issuance of ours', async () => {
  assert.deepEqual(await issue([out(1000n, SUPPLY, fungible(999998n)), out(1000n, OTHER, key), out(1000n, WALLET, plain(2n))], OTHER), []);
});
