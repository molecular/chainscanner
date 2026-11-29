import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { POT_LOCKING, SIDECAR_LOCKING, offerId, position } from '../src/protocols/bchguru.ts';
import { buildContext } from '../src/context.ts';
import { cashAddress } from '../src/derive.ts';
import { bchGuru, tokenGenesis } from '../src/patterns/index.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// A made-up bet: the wallet offers 1000 tokens; 300 are matched quietly, 600 more with 100 paid back.
const TOKEN = 'f0'.repeat(32);
const PREP = 'a0'.repeat(32); // its output 0 is spent by the offer, so this is the offer's category
const THEIRS = 'b0'.repeat(32);
const [OFFER, QUIET, MATCH, LOST, WON] = ['01', '02', '03', '04', '05'].map((byte) => byte.repeat(32)) as [string, string, string, string, string];
const WALLET = hexToBin(`76a914${'77'.repeat(20)}88ac`);
const OTHER = hexToBin(`76a914${'99'.repeat(20)}88ac`);
const p2sh32 = (byte: string) => hexToBin(`aa20${byte.repeat(32)}87`);
const OFFER_CONTRACT = p2sh32('0f');
const THEIR_OFFER = p2sh32('1f');
const POSITION_A = p2sh32('2a'); // one per event
const POSITION_B = p2sh32('2b');
const owners = new Map<string, Owner>([[binToHex(WALLET), { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const le4 = (value: number) => binToHex(Uint8Array.from({ length: 4 }, (_, i) => (value >> (8 * i)) & 255));
const nft = (category: string, commitment = ''): Output['token'] => ({ category: hexToBin(category), amount: 0n, nft: { capability: 'minting', commitment: hexToBin(commitment) } });
const tokens = (amount: bigint): Output['token'] => ({ category: hexToBin(TOKEN), amount });
const out = (sats: bigint, lockingBytecode: Uint8Array, token?: Output['token']): Output => ({ lockingBytecode, valueSatoshis: sats, ...(token ? { token } : {}) });
const sidecar = (amount: bigint) => out(1000n, hexToBin(SIDECAR_LOCKING), tokens(amount));
const pot = (amount: bigint) => out(1000n, hexToBin(POT_LOCKING), tokens(amount));
const held = (category: string, stake: number, payTo: Uint8Array) => nft(category, le4(stake) + binToHex(payTo));
const input = (txid: string, vout: number) => ({ outpointTransactionHash: hexToBin(txid), outpointIndex: vout, sequenceNumber: 0, unlockingBytecode: new Uint8Array() });
const tx = (inputs: TransactionBCH['inputs'], outputs: Output[]): TransactionBCH => ({ version: 2, locktime: 0, inputs, outputs });

const prep = tx([], [out(5000n, WALLET), out(1000n, WALLET, tokens(1000n))]);
const offer = tx([input(PREP, 0), input(PREP, 1)], [out(3000n, OFFER_CONTRACT, nft(PREP)), sidecar(1000n)]);
const theirOffers = tx([], [out(3000n, THEIR_OFFER, nft(THEIRS)), sidecar(5000n), out(3000n, THEIR_OFFER, nft(THEIRS)), sidecar(5000n)]);
// 300 matched; 700 stay on offer; nothing goes to the wallet.
const quiet = tx(
  [input(OFFER, 0), input(OFFER, 1), input(THEIRS, 0), input(THEIRS, 1)],
  [out(1000n, POSITION_A, held(PREP, 300, WALLET)), out(1000n, POSITION_B, held(THEIRS, 200, OTHER)), pot(500n), out(3000n, OFFER_CONTRACT, nft(PREP)), sidecar(700n), out(4000n, OTHER, tokens(4800n))],
);
// 600 matched; the last 100 come back.
const match = tx(
  [input(QUIET, 3), input(QUIET, 4), input(THEIRS, 2), input(THEIRS, 3)],
  [out(1000n, POSITION_A, held(PREP, 600, WALLET)), out(1000n, POSITION_B, held(THEIRS, 400, OTHER)), pot(1000n), out(3000n, WALLET, tokens(100n)), out(1000n, WALLET), out(4000n, OTHER, tokens(4600n))],
);
const lost = tx([input(QUIET, 0), input(QUIET, 1), input(QUIET, 2)], [out(1000n, OTHER, tokens(495n)), out(1000n, OTHER, tokens(5n))]);
const won = tx([input(MATCH, 0), input(MATCH, 1), input(MATCH, 2)], [out(1000n, WALLET, tokens(990n)), out(1000n, OTHER, tokens(10n))]);

const txs: Record<string, TransactionBCH> = { [PREP]: prep, [OFFER]: offer, [THEIRS]: theirOffers, [QUIET]: quiet, [MATCH]: match, [LOST]: lost, [WON]: won };
const histories: Record<string, string[]> = {
  [cashAddress(OFFER_CONTRACT)]: [OFFER, QUIET, MATCH],
  [cashAddress(POSITION_A)]: [QUIET, MATCH, LOST, WON],
  // Shared by every bet there is.
  [cashAddress(POSITION_B)]: Array.from({ length: 3000 }, (_, i) => i.toString(16).padStart(64, '0')),
};
const block = { height: 950000, timestamp: 1778000000 };
const chain = {
  transaction: async (txid: string) => txs[txid] ?? assert.fail(`unexpected fetch of ${txid}`),
  addressHistory: async (address: string) => histories[address] ?? assert.fail(`unexpected history of ${address}`),
  prefetch: async () => {},
  block: async () => ({ height: 950001, timestamp: 1778000600 }),
  memo: async (_key: string, compute: () => Promise<unknown>) => compute(),
  warn: (message: string) => assert.fail(message),
} as unknown as ChainAccess;
const context = (txid: string) => buildContext(txid, txs[txid]!, block, new Map(Object.entries(txs)), owners);
const picked = (row: Record<string, unknown>, ...keys: string[]) => keys.map((key) => row[key]);
const KEYS = ['txid', 'event', 'token_amount', 'returned_token_amount', 'pot_token_amount', 'payout_txid', 'payout_token_amount', 'bch_delta', 'tx_fee_bch'];

test('outputs: offer, position, neither', () => {
  assert.equal(offerId(offer.outputs[0], offer.outputs[1]), PREP);
  assert.equal(offerId(offer.outputs[0], undefined), undefined);
  assert.equal(offerId(quiet.outputs[0], quiet.outputs[1]), undefined);
  assert.deepEqual(position(quiet.outputs[0]), { offerId: PREP, stake: 300n, payoutLocking: binToHex(WALLET) });
  assert.equal(position(offer.outputs[0]), undefined);
  assert.equal(position(offer.outputs[1]), undefined);
});

test('offer: its row, plus the matches that happen without the wallet', async () => {
  const rows = await bchGuru.match(context(OFFER), chain);
  assert.deepEqual(Object.keys(rows[0]!), [...bchGuru.columns]);
  assert.deepEqual(rows.map((row) => picked(row, ...KEYS)), [
    [OFFER, 'offer', 1000n, null, null, null, null, '-0.00006000', '0.00002000'],
    // Lost: the payout gave the wallet nothing.
    [QUIET, 'match', 300n, 0n, 500n, LOST, 0n, '0.00000000', null],
  ]);
  assert.deepEqual(picked(rows[1]!, 'offer_id', 'token_category', 'height', 'position_address'), [PREP, TOKEN, 950001, cashAddress(POSITION_A)]);
  // Only a decided match says when it was decided.
  assert.deepEqual(rows.map((row) => row.payout_timestamp), [null, '2026-05-05T17:03:20.000Z']);
});

test('match that pays the rest back, and the payout of a won bet', async () => {
  const matched = await bchGuru.match(context(MATCH), chain);
  assert.deepEqual(matched.map((row) => picked(row, ...KEYS)), [[MATCH, 'match', 600n, 100n, 1000n, WON, 990n, '0.00004000', null]]);
  const paid = await bchGuru.match(context(WON), chain);
  assert.deepEqual(paid.map((row) => picked(row, ...KEYS, 'offer_id')), [[WON, 'payout', 990n, null, 1000n, null, null, '0.00001000', null, PREP]]);
  // The quiet match and the lost payout do not involve the wallet at all.
  assert.deepEqual(await bchGuru.match(context(LOST), chain), []);
});

test('refund: the offer comes back unmatched', async () => {
  const refund = tx([input(OFFER, 0), input(OFFER, 1)], [out(3000n, WALLET, tokens(1000n))]);
  const ctx = buildContext('06'.repeat(32), refund, block, new Map(Object.entries(txs)), owners);
  const rows = await bchGuru.match(ctx, chain);
  assert.deepEqual(rows.map((row) => picked(row, 'event', 'offer_id', 'token_amount', 'bch_delta')), [['refund', PREP, 1000n, '0.00003000']]);
});

test('the category made for an offer is not reported as a token genesis by the scan', async () => {
  // token-genesis would match on its own; the tiers keep it from seeing a transaction bchguru has rows for.
  assert.equal((await tokenGenesis.match(context(OFFER), chain)).length, 1);
  assert.ok((bchGuru.tier ?? 0) < (tokenGenesis.tier ?? 0));
});
