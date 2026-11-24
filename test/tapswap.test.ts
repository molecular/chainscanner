import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { binToHex, encodeDataPush, encodeLockingBytecodeP2sh20, hash160, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { OFFER_CODE, OFFER_CONTRACT_ID, offerLockingBytecode, parseOfferAnnouncement, parseOfferSpend } from '../src/protocols/tapswap.ts';
import { tapSwap } from '../src/patterns/index.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// Made-up offers: the real contract code with made-up parameters.
const MARKETPLACE = 'e1'.repeat(20);
const MAKER = 'a5'.repeat(20);
const push = (hex: string) => binToHex(encodeDataPush(hexToBin(hex)));
const FEE = 'c0c62d'; // 3000000
const SATS = '00e1f505'; // 100000000
/** fee, marketplace, maker, wanted amount, commitment, category, wanted sats; then the code. */
const redeem = (maker = MAKER, wanted = ['', '', '']) => [FEE, MARKETPLACE, maker, ...wanted, SATS].map(push).join('') + OFFER_CODE;
const take = (script = redeem()) => hexToBin('0000' + push(script));
const cancel = (script = redeem()) => hexToBin(push(`02${'07'.repeat(32)}`) + push('bb'.repeat(65)) + push(script));
const announcement = (maker = MAKER, id = OFFER_CONTRACT_ID) =>
  hexToBin('6a' + ['4d505357', '04', id, MARKETPLACE, SATS, '', '', '', maker, FEE].map(push).join(''));

test('the contract id is the start of the hash of the code', () => {
  assert.equal(createHash('sha256').update(hexToBin(OFFER_CODE)).digest('hex').slice(0, 8), OFFER_CONTRACT_ID);
});

test('offer recognised from its spend: parameters, taken or cancelled', () => {
  const { pushed, ...taken } = parseOfferSpend(take())!;
  assert.equal(pushed.length, 7);
  assert.deepEqual(taken, {
    feeSats: 3000000n,
    marketplacePkh: MARKETPLACE,
    makerPkh: MAKER,
    wantSats: 100000000n,
    wantCategory: '',
    wantCommitment: '',
    wantAmount: 0n,
    kind: 'take',
  });
  assert.equal(parseOfferSpend(cancel())!.kind, 'cancel');
  // Wanted tokens: small amounts are pushed as OP_1..OP_16, the category is reversed in script.
  const wanted = parseOfferSpend(take(redeem(MAKER, ['05', 'beef', `01${'00'.repeat(30)}ff`])))!;
  assert.deepEqual([wanted.wantAmount, wanted.wantCommitment, wanted.wantCategory], [5n, 'beef', `ff${'00'.repeat(30)}01`]);
});

test('not an offer: other scripts, or the code with the wrong number of parameters', () => {
  assert.equal(parseOfferSpend(hexToBin(push('aa'.repeat(65)) + push(`02${'10'.repeat(32)}`))), undefined);
  assert.equal(parseOfferSpend(hexToBin('0000' + push(push(FEE) + OFFER_CODE))), undefined);
  assert.equal(parseOfferSpend(new Uint8Array()), undefined);
});

test('announcement: gives the offer and the address of the contract holding it', () => {
  const { offer, contractId } = parseOfferAnnouncement(announcement())!;
  assert.equal(contractId, OFFER_CONTRACT_ID);
  assert.deepEqual([offer!.makerPkh, offer!.wantSats, offer!.feeSats], [MAKER, 100000000n, 3000000n]);
  assert.deepEqual(offerLockingBytecode(offer!), encodeLockingBytecodeP2sh20(hash160(hexToBin(redeem()))));
  assert.deepEqual(parseOfferAnnouncement(announcement(MAKER, '01020304')), { contractId: '01020304' });
  assert.equal(parseOfferAnnouncement(hexToBin('6a' + push('53554d4d4f4e'))), undefined);
  assert.equal(parseOfferAnnouncement(hexToBin(`76a914${MAKER}88ac`)), undefined);
});

// The wallet owns WALLET; the maker of the offer is either someone else or the wallet.
const WALLET_PKH = '77'.repeat(20);
const p2pkh = (pkh: string) => hexToBin(`76a914${pkh}88ac`);
const owners = new Map<string, Owner>([[binToHex(p2pkh(WALLET_PKH)), { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const NFT: Output['token'] = { category: hexToBin('c4'.repeat(32)), amount: 0n, nft: { capability: 'none', commitment: hexToBin('0105') } };
const out = (sats: bigint, lockingBytecode: Uint8Array, token?: Output['token']): Output => ({
  lockingBytecode,
  valueSatoshis: sats,
  ...(token ? { token } : {}),
});
const contract = (maker: string) => encodeLockingBytecodeP2sh20(hash160(hexToBin(redeem(maker))));
const input = (txid: string, vout: number, unlockingBytecode: Uint8Array = new Uint8Array()) => ({
  outpointTransactionHash: hexToBin(txid),
  outpointIndex: vout,
  sequenceNumber: 0,
  unlockingBytecode,
});
const tx = (inputs: TransactionBCH['inputs'], outputs: Output[]): TransactionBCH => ({ version: 2, locktime: 0, inputs, outputs });
const block = { height: 800000, timestamp: 1687000000 };
const warnings: string[] = [];
const chain = { warn: (message: string) => warnings.push(message) } as unknown as ChainAccess;
const OFFER = '0f'.repeat(32);
const FUNDS = 'a0'.repeat(32);
const TXID = '7a'.repeat(32);
const funds = tx([], [out(200000000n, p2pkh(WALLET_PKH)), out(1000n, p2pkh(WALLET_PKH), NFT)]);
const picked = (row: Record<string, unknown>, ...keys: string[]) => keys.map((key) => row[key]);

test('take as taker: the wallet pays the maker and the fee and gets what was offered', async () => {
  const offered = tx([], [out(1000n, contract(MAKER), NFT)]);
  const taking = tx(
    [input(OFFER, 0, take()), input(FUNDS, 0)],
    [out(100000000n, p2pkh(MAKER)), out(1000n, p2pkh(WALLET_PKH), NFT), out(3000000n, p2pkh(MARKETPLACE)), out(96999500n, p2pkh(WALLET_PKH))],
  );
  const ctx = buildContext(TXID, taking, block, new Map([[OFFER, offered], [FUNDS, funds]]), owners);
  const rows = await tapSwap.match(ctx, chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...tapSwap.columns]);
  const { txid, height, timestamp, offer_address, ...rest } = rows[0]!;
  assert.match(String(offer_address), /^bitcoincash:p/);
  assert.deepEqual(rest, {
    wallet_name: 'w',
    event: 'take',
    role: 'taker',
    offer_txid: OFFER,
    offered_bch: '0.00001000',
    offered_token_category: 'c4'.repeat(32),
    offered_token_amount: 0n,
    offered_nft_count: 1,
    offered_nft_commitment: '0105',
    wanted_bch: '1.00000000',
    wanted_token_category: null,
    wanted_token_amount: null,
    wanted_nft_commitment: null,
    platform_fee_bch: '0.03000000',
    bch_delta: '-1.02999500',
    tx_fee_bch: '0.00000500',
  });
});

test('take as maker: someone else takes the wallet’s offer', async () => {
  const offered = tx([], [out(1000n, contract(WALLET_PKH), NFT), out(103001000n, p2pkh(MAKER))]);
  const taking = tx(
    [input(OFFER, 0, take(redeem(WALLET_PKH))), input(OFFER, 1)],
    [out(100000000n, p2pkh(WALLET_PKH)), out(1000n, p2pkh(MAKER), NFT), out(3000000n, p2pkh(MARKETPLACE))],
  );
  const ctx = buildContext(TXID, taking, block, new Map([[OFFER, offered]]), owners);
  const rows = await tapSwap.match(ctx, chain);
  assert.deepEqual(picked(rows[0]!, 'event', 'role', 'bch_delta', 'tx_fee_bch'), ['take', 'maker', '1.00000000', null]);
  assert.equal(rows.length, 1);
});

test('create and cancel: the wallet locks an NFT in an offer and takes it back', async () => {
  const creating = tx(
    [input(FUNDS, 1), input(FUNDS, 0)],
    [out(1000n, contract(WALLET_PKH), NFT), out(0n, announcement(WALLET_PKH)), out(199999500n, p2pkh(WALLET_PKH))],
  );
  const created = await tapSwap.match(buildContext(OFFER, creating, block, new Map([[FUNDS, funds]]), owners), chain);
  assert.deepEqual(
    picked(created[0]!, 'event', 'role', 'offer_txid', 'offered_nft_commitment', 'wanted_bch', 'bch_delta', 'tx_fee_bch'),
    ['create', 'maker', OFFER, '0105', '1.00000000', '-0.00001500', '0.00000500'],
  );
  assert.equal(created.length, 1);

  const cancelling = tx([input(OFFER, 0, cancel(redeem(WALLET_PKH))), input(OFFER, 2)], [out(1000n, p2pkh(WALLET_PKH), NFT), out(199999000n, p2pkh(WALLET_PKH))]);
  const cancelled = await tapSwap.match(buildContext(TXID, cancelling, block, new Map([[OFFER, creating]]), owners), chain);
  assert.deepEqual(picked(cancelled[0]!, 'event', 'role', 'offer_txid', 'bch_delta'), ['cancel', 'maker', OFFER, '0.00000500']);
  assert.equal(cancelled.length, 1);
});

test('announcements that cannot be matched are warned about, not guessed', async () => {
  warnings.length = 0;
  const unknown = tx([input(FUNDS, 0)], [out(1000n, contract(WALLET_PKH)), out(0n, announcement(WALLET_PKH, '01020304'))]);
  assert.deepEqual(await tapSwap.match(buildContext(TXID, unknown, block, new Map([[FUNDS, funds]]), owners), chain), []);
  // Announced for one maker, but the output holds an offer of another.
  const mismatch = tx([input(FUNDS, 0)], [out(1000n, contract(MAKER)), out(0n, announcement(WALLET_PKH))]);
  assert.deepEqual(await tapSwap.match(buildContext(TXID, mismatch, block, new Map([[FUNDS, funds]]), owners), chain), []);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /unknown contract 01020304/);
});
