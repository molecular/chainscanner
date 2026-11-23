import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { binToHex, encodeDataPush, encodeLockingBytecodeP2sh20, hash160, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { MINT_CODE, nftMints } from '../src/patterns/nft-mints.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// A made-up collection sold through the real contract code.
const CATEGORY = 'c4'.repeat(32);
const push = (hex: string) => binToHex(encodeDataPush(hexToBin(hex)));
const REDEEM = ['c4c4c4c4', '5e'.repeat(20), 'e803', '1027'].map(push).join('') + MINT_CODE;
const CONTRACT = encodeLockingBytecodeP2sh20(hash160(hexToBin(REDEEM)));
const WALLET = hexToBin(`76a914${'77'.repeat(20)}88ac`);
const owners = new Map<string, Owner>([[binToHex(WALLET), { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const nft = (commitment: string, capability: 'none' | 'minting' = 'none', category = CATEGORY): Output['token'] => ({
  category: hexToBin(category),
  amount: 0n,
  nft: { capability, commitment: hexToBin(commitment) },
});
const out = (sats: bigint, lockingBytecode: Uint8Array, token?: Output['token']): Output => ({
  lockingBytecode,
  valueSatoshis: sats,
  ...(token ? { token } : {}),
});
const input = (txid: string, vout: number, unlockingBytecode: Uint8Array = new Uint8Array()) => ({
  outpointTransactionHash: hexToBin(txid),
  outpointIndex: vout,
  sequenceNumber: 0,
  unlockingBytecode,
});
const tx = (inputs: TransactionBCH['inputs'], outputs: Output[]): TransactionBCH => ({ version: 2, locktime: 0, inputs, outputs });
const block = { height: 800000, timestamp: 1687000000 };
const chain = {} as ChainAccess;
const PREVIOUS = 'a0'.repeat(32);
const TXID = '7a'.repeat(32);
const previous = tx([], [out(50001000n, CONTRACT, nft('feed0500', 'minting')), out(9000000n, WALLET)]);
const spend = (script: string) => hexToBin('00' + push(script));
const match = (inputs: TransactionBCH['inputs'], outputs: Output[], parent = previous) =>
  nftMints.match(buildContext(TXID, tx(inputs, outputs), block, new Map([[PREVIOUS, parent]]), owners), chain);

test('the code is the one identified on chain', () => {
  assert.equal(createHash('sha256').update(hexToBin(MINT_CODE)).digest('hex').slice(0, 8), '84146b10');
});

test('mint: the wallet pays the contract and gets the new NFT', async () => {
  const rows = await match(
    [input(PREVIOUS, 0, spend(REDEEM)), input(PREVIOUS, 1)],
    [out(56501000n, CONTRACT, nft('feed0600', 'minting')), out(1000n, WALLET, nft('0600')), out(2498200n, WALLET)],
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...nftMints.columns]);
  const { txid, height, timestamp, contract_address, ...rest } = rows[0]!;
  assert.match(String(contract_address), /^bitcoincash:p/);
  assert.deepEqual(rest, {
    wallet_name: 'w',
    token_category: CATEGORY,
    nft_count: 1,
    nft_commitments: '0600',
    contract_bch_delta: '0.06500000',
    bch_delta: '-0.06500800',
    tx_fee_bch: '0.00000800',
  });
});

test('not a mint: another contract with the same shape, or the NFT goes to someone else', async () => {
  // Same shape, but the contract is not the minting contract (e.g. a deposit that hands out a receipt).
  const other = ['c4c4c4c4'].map(push).join('') + '51';
  assert.deepEqual(
    await match(
      [input(PREVIOUS, 0, spend(other)), input(PREVIOUS, 1)],
      [out(56501000n, CONTRACT, nft('feed0600', 'minting')), out(1000n, WALLET, nft('0600')), out(2498200n, WALLET)],
    ),
    [],
  );
  const ELSEWHERE = hexToBin(`76a914${'99'.repeat(20)}88ac`);
  assert.deepEqual(
    await match(
      [input(PREVIOUS, 0, spend(REDEEM)), input(PREVIOUS, 1)],
      [out(56501000n, CONTRACT, nft('feed0600', 'minting')), out(1000n, ELSEWHERE, nft('0600')), out(2498200n, WALLET)],
    ),
    [],
  );
});
