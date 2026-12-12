import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, encodeDataPush, encodeLockingBytecodeP2pkh, encodeLockingBytecodeP2sh20, hash160, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { parseAnyHedgeSpend } from '../src/protocols/anyhedge.ts';
import { buildContext } from '../src/context.ts';
import { anyHedge, bchTransfers } from '../src/patterns/index.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// Made-up contracts: real contract code (taken from the module by way of a known suffix), made-up parameters.
const CODE_TAIL = '00cc7b9d00cd557a8851cc9d51cd547a8777777768';
const V011 =
  '5c79009c637b695c7a7cad5b7a7cad6d6d6d6d6d51675c7a519dc3519d5f7a5f795779bb5d7a5d79577abb5c79587f77547f7581' +
  '7600a0695c79587f77547f75818c9d5c7a547f75815b799f695b795c7f77817600a0695979a35879a45c7a547f7581765c7aa269' +
  '5b7aa2785a7a8b5b7aa5919b6902220276587a537a96a47c577a527994a4c4529d' +
  CODE_TAIL;
const V012 =
  '5d79009c637b695d7a7cad5c7a7cad6d6d6d6d6d7551675d7a519dc3519d607a60795779bb5e7a5e79577abb5d79587f77547f75' +
  '817600a0695d79587f77547f75818c9d5d7a547f75815c799f695c795c7f77817600a0695a79a35979a45d7a547f7581765d7aa2' +
  '695c7aa2785b7a8b5c7aa5919b6902340576587a537a96587a94a47c577a527994a4c4529d' +
  CODE_TAIL;

const SHORT_KEY = `02${'51'.repeat(32)}`;
const LONG_KEY = `03${'10'.repeat(32)}`;
const SHORT_LOCK = binToHex(encodeLockingBytecodeP2pkh(hash160(hexToBin(SHORT_KEY))));
const LONG_LOCK = `76a914${'77'.repeat(20)}88ac`;
const push = (hex: string) => binToHex(encodeDataPush(hexToBin(hex)));
const MATURITY = '2cc5ff63'; // 1677706540
/** Constructor parameters as pushed, then the code. v0.12 has one more number. */
const redeem = (code: string) =>
  [MATURITY, 'ec8cff63', 'ff0401', 'c229', '55484c', ...(code === V012 ? ['40420f'] : []), 'fc4564710c', `02${'0c'.repeat(32)}`, LONG_LOCK, SHORT_LOCK]
    .map(push)
    .join('') +
  '51' +
  push(LONG_KEY) +
  push(SHORT_KEY) +
  code;
const message = (timestamp: string) => `${timestamp}ef080700c8050700e9330000`;
const payout = (code: string, timestamp: string) =>
  hexToBin(push('aa'.repeat(64)) + push(message('f6c4ff63')) + push('bb'.repeat(64)) + push(message(timestamp)) + '51' + push(redeem(code)));
const mutual = (code: string) => hexToBin(push('aa'.repeat(65)) + push('bb'.repeat(65)) + '00' + push(redeem(code)));

test('contract recognised from its spend: version, parameters, how it ended', () => {
  const matured = parseAnyHedgeSpend(payout(V011, '32c5ff63'))!;
  assert.deepEqual(matured, {
    version: 'v0.11',
    settlementType: 'maturation',
    shortLockScript: SHORT_LOCK,
    longLockScript: LONG_LOCK,
    shortPublicKey: SHORT_KEY,
    longPublicKey: LONG_KEY,
    payoutSats: 4999253n,
    startTimestamp: 1677692140,
    maturityTimestamp: 1677706540,
  });
  // An oracle message from before maturity can only settle by liquidation.
  assert.equal(parseAnyHedgeSpend(payout(V011, '2bc5ff63'))!.settlementType, 'liquidation');
  assert.equal(parseAnyHedgeSpend(mutual(V011))!.settlementType, 'mutual');
  const v12 = parseAnyHedgeSpend(payout(V012, '2cc5ff63'))!;
  assert.deepEqual([v12.version, v12.settlementType, v12.payoutSats, v12.longLockScript], ['v0.12', 'maturation', 4999253n, LONG_LOCK]);
});

// v0.10: the published contract code, made-up parameters.
const V010 =
  '5a79009c635b795d797ea9885c7a5b7aad5b7a5b7aad6d6d6d6d6d51675a7a519d5a79547f7701207f01207f7701247f82012894' +
  '7f7701207f757b7baa887b5c795e797e5f797ea98801117a0111795f7abb5d7a5e7a6e7c828c7f755e7aa87bbbad5c79547f7776' +
  '01247f77527f75815e7a547f75817b547f75817800a0697c5a79a35979a47804ff64cd1d9f6978b175785c7a5d798ba5697c5b7a' +
  '9f637659798b5b79a591696778519d685479789657797c54807e81557a527997577a827754527982779478a3007880537a54807e' +
  '817b7b94537a7c7f778196935479a3547a789402220258805857798277945779547a5279807e5279855a7a7e577a547a537a807e' +
  '7b85577a7e537a7b7b7eaa886d6d5168';
// maturityHeight 660000, earliestLiquidationHeight 659900, liquidation prices, no truncation, payout 5000000 sats, units, two hashes.
const redeem010 = ['20120a', 'bc110a', 'a861', '204e', '', '', '404b4c', '00ca9a3b', '11'.repeat(20), '22'.repeat(20)].map(push).join('') + V010;
/** An oracle message: price(4) + block height(4) + block hash(32) + two sequences and a timestamp. */
const message010 = (height: string) => `50c30000${height}${'ab'.repeat(32)}0100050000000d0c8f5f`;
const lock = (hex: string) => push(`${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`);
const payout010 = (height: string) =>
  hexToBin(
    push('aa'.repeat(64)) + push(message010(height)) + push(`02${'0d'.repeat(32)}`) + push('bb'.repeat(65)) + push(`02${'0c'.repeat(32)}`) +
      lock(LONG_LOCK) + lock(SHORT_LOCK) + push('ee'.repeat(300)) + '51' + push(redeem010),
  );
const mutual010 = hexToBin(push('aa'.repeat(65)) + push('bb'.repeat(65)) + push(LONG_KEY) + push(SHORT_KEY) + '00' + push(redeem010));

test('v0.10 contracts: lock scripts come from the payout, block heights decide how it ended', () => {
  assert.deepEqual(parseAnyHedgeSpend(payout010('20120a00')), {
    version: 'v0.10',
    settlementType: 'maturation',
    shortLockScript: SHORT_LOCK,
    longLockScript: LONG_LOCK,
    shortPublicKey: '',
    longPublicKey: '',
    payoutSats: 5000000n,
    startTimestamp: null,
    maturityTimestamp: null,
  });
  assert.equal(parseAnyHedgeSpend(payout010('1f120a00'))!.settlementType, 'liquidation');
  const redeemed = parseAnyHedgeSpend(mutual010)!;
  assert.deepEqual([redeemed.settlementType, redeemed.shortPublicKey, redeemed.longPublicKey, redeemed.shortLockScript], ['mutual', SHORT_KEY, LONG_KEY, '']);
  // The code with a parameter missing is not the contract.
  assert.equal(parseAnyHedgeSpend(hexToBin('51' + push(redeem010.slice(8)))), undefined);
});

test('not AnyHedge: other scripts, or the code with the wrong number of parameters', () => {
  assert.equal(parseAnyHedgeSpend(hexToBin(push('aa'.repeat(65)) + push(`02${'10'.repeat(32)}`))), undefined);
  assert.equal(parseAnyHedgeSpend(hexToBin('51' + push(push(MATURITY) + V011))), undefined);
  assert.equal(parseAnyHedgeSpend(new Uint8Array()), undefined);
});

// A long position of the wallet: it funds together with the other side and is paid at settlement.
const WALLET = hexToBin(LONG_LOCK);
const OTHER = hexToBin(SHORT_LOCK);
const owners = new Map<string, Owner>([[LONG_LOCK, { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const CONTRACT = encodeLockingBytecodeP2sh20(hash160(hexToBin(redeem(V011))));
const out = (sats: bigint, lockingBytecode: Uint8Array): Output => ({ lockingBytecode, valueSatoshis: sats });
const block = { height: 782072, timestamp: 1677692621 };
const FUND = 'f0'.repeat(32);
const SETTLE = '5e'.repeat(32);
const input = (txid: string, vout: number, unlockingBytecode: Uint8Array = new Uint8Array()) => ({
  outpointTransactionHash: hexToBin(txid),
  outpointIndex: vout,
  sequenceNumber: 0,
  unlockingBytecode,
});
const parent: TransactionBCH = { version: 2, locktime: 0, inputs: [], outputs: [out(3999252n, OTHER), out(1029673n, WALLET)] };
const funding: TransactionBCH = {
  version: 2,
  locktime: 0,
  inputs: [input('a0'.repeat(32), 0), input('a0'.repeat(32), 1)],
  outputs: [out(5000428n, CONTRACT), out(28125n, OTHER)],
};
const settlement: TransactionBCH = {
  version: 2,
  locktime: 0,
  inputs: [input(FUND, 0, payout(V011, '32c5ff63'))],
  outputs: [out(4020916n, OTHER), out(978337n, WALLET)],
};

function fakeChain(history: string[], txs: Record<string, TransactionBCH>) {
  const asked: string[] = [];
  const chain = {
    transaction: async (txid: string) => txs[txid] ?? assert.fail(`unexpected fetch of ${txid}`),
    addressHistory: async (address: string) => (asked.push(address), history),
    memo: async (_key: string, compute: () => Promise<unknown>) => compute(),
  } as unknown as ChainAccess;
  return { chain, asked };
}
const fundingCtx = buildContext(FUND, funding, block, new Map([['a0'.repeat(32), parent]]), owners);

test('settlement row: side, payouts of both sides, link to the funding', async () => {
  const ctx = buildContext(SETTLE, settlement, block, new Map([[FUND, funding]]), owners);
  const rows = await anyHedge.match(ctx, fakeChain([], {}).chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...anyHedge.columns]);
  const { txid, height, timestamp, contract_address, ...rest } = rows[0]!;
  assert.match(String(contract_address), /^bitcoincash:p/);
  assert.deepEqual(rest, {
    wallet_name: 'w',
    event: 'settlement',
    version: 'v0.11',
    side: 'long',
    bch_delta: '0.00978337',
    settlement_type: 'maturation',
    short_payout_bch: '0.04020916',
    long_payout_bch: '0.00978337',
    maturity_timestamp: '2023-03-01T21:35:40.000Z',
    funding_txid: FUND,
    settlement_txid: SETTLE,
    tx_fee_bch: null,
  });
});

test('funding row: written once the contract address shows a settlement', async () => {
  const { chain, asked } = fakeChain([FUND, SETTLE], { [SETTLE]: settlement });
  const rows = await anyHedge.match(fundingCtx, chain);
  assert.equal(asked.length, 1);
  assert.deepEqual(
    [rows[0]!.event, rows[0]!.side, rows[0]!.bch_delta, rows[0]!.funding_txid, rows[0]!.settlement_txid, rows[0]!.tx_fee_bch, rows.length],
    ['funding', 'long', '-0.01029673', FUND, SETTLE, '0.00000372', 1],
  );
});

test('no funding row while unsettled, when spent by something else, or for a busy address', async () => {
  assert.deepEqual(await anyHedge.match(fundingCtx, fakeChain([FUND], {}).chain), []);
  const other: TransactionBCH = { ...settlement, inputs: [input(FUND, 0, hexToBin('00'))] };
  assert.deepEqual(await anyHedge.match(fundingCtx, fakeChain([FUND, SETTLE], { [SETTLE]: other }).chain), []);
  const busy = Array.from({ length: 30 }, (_, i) => i.toString(16).padStart(64, '0'));
  assert.deepEqual(await anyHedge.match(fundingCtx, fakeChain(busy, {}).chain), []);
});

test('a plain payment to a script address stays a transfer and asks nothing when the wallet does not pay', async () => {
  const receive: TransactionBCH = { ...funding, inputs: [input('a0'.repeat(32), 0)], outputs: [out(100n, CONTRACT), out(5n, WALLET)] };
  const ctx = buildContext('ab'.repeat(32), receive, block, new Map([['a0'.repeat(32), parent]]), owners);
  const { chain, asked } = fakeChain([], {});
  assert.deepEqual(await anyHedge.match(ctx, chain), []);
  assert.deepEqual(asked, []);
  assert.equal((await bchTransfers.match(ctx, chain)).length, 1);
});
