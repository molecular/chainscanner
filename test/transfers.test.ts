import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { binToHex, encodeDataPush, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { spendsIssuanceFund } from '../src/protocols/olando.ts';
import { bchTransfers, poolSwaps, tokenGenesis, tokenTransfers, unaccounted } from '../src/patterns/index.ts';
import { cauldron, poolLockingBytecode } from '../src/protocols/pools.ts';
import { dropClaimed, groupTiers, matchTiers } from '../src/tiers.ts';
import type { ChainAccess, Owner, Pattern, Row } from '../src/types.ts';

const lock = (byte: string) => hexToBin(`76a914${byte.repeat(20)}88ac`);
const A = lock('a1');
const B = lock('b1');
const OTHER = lock('99');
const owners = new Map<string, Owner>([
  [`76a914${'a1'.repeat(20)}88ac`, { wallet: 'alice', chain: 0, index: 0, address: 'a' }],
  [`76a914${'b1'.repeat(20)}88ac`, { wallet: 'bob', chain: 0, index: 0, address: 'b' }],
]);
const CAT = 'c0'.repeat(32);
const out = (sats: bigint, lockingBytecode: Uint8Array, tokens?: bigint, nft?: string): Output => ({
  lockingBytecode,
  valueSatoshis: sats,
  ...(tokens === undefined && nft === undefined
    ? {}
    : {
        token: {
          category: hexToBin(CAT),
          amount: tokens ?? 0n,
          ...(nft === undefined ? {} : { nft: { capability: 'none' as const, commitment: hexToBin(nft) } }),
        },
      }),
});
const block = { height: 900000, timestamp: 1700000000 };
const chain = {} as ChainAccess;

/** A transaction spending one output per entry of `spent`, paying `outputs`. */
function context(spent: Output[], outputs: Output[], unlocking: Uint8Array[] = []) {
  const parent: TransactionBCH = { version: 2, locktime: 0, inputs: [], outputs: spent };
  const tx: TransactionBCH = {
    version: 2,
    locktime: 0,
    inputs: spent.map((_, index) => ({
      outpointTransactionHash: hexToBin('aa'.repeat(32)),
      outpointIndex: index,
      sequenceNumber: 0,
      unlockingBytecode: unlocking[index] ?? new Uint8Array(),
    })),
    outputs,
  };
  return buildContext('11'.repeat(32), tx, block, new Map([['aa'.repeat(32), parent]]), owners);
}
const pick = (rows: Row[], ...columns: string[]) => rows.map((row) => columns.map((column) => row[column]));

test('BCH sent: delta includes the fee, the fee is named, the receiver is listed', async () => {
  const ctx = context([out(100000n, A)], [out(30000n, OTHER), out(69000n, A)]);
  const rows = await bchTransfers.match(ctx, chain);
  assert.deepEqual(Object.keys(rows[0]!), [...bchTransfers.columns]);
  assert.deepEqual(pick(rows, 'wallet_name', 'direction', 'bch_delta', 'tx_fee_bch', 'internal'), [
    ['alice', 'send', '-0.00031000', '0.00001000', 'false'],
  ]);
  assert.match(String(rows[0]!.counterparty_addresses), /^bitcoincash:q/);
  assert.deepEqual(await tokenTransfers.match(ctx, chain), []);
});

test('BCH received: no fee on the row, the sender is listed', async () => {
  const rows = await bchTransfers.match(context([out(100000n, OTHER)], [out(30000n, A), out(69000n, OTHER)]), chain);
  assert.deepEqual(pick(rows, 'wallet_name', 'direction', 'bch_delta', 'tx_fee_bch', 'internal'), [
    ['alice', 'receive', '0.00030000', null, 'false'],
  ]);
  assert.notEqual(rows[0]!.counterparty_addresses, '');
});

test('between two scanned wallets: one row each, marked internal', async () => {
  const rows = await bchTransfers.match(context([out(100000n, A)], [out(30000n, B), out(69000n, A)]), chain);
  assert.deepEqual(pick(rows, 'wallet_name', 'direction', 'bch_delta', 'tx_fee_bch', 'internal', 'counterparty_addresses'), [
    ['alice', 'send', '-0.00031000', '0.00001000', 'true', ''],
    ['bob', 'receive', '0.00030000', null, 'true', ''],
  ]);
});

test('coins moved between own addresses without a fee: a row with a delta of 0, and nothing left unaccounted', async () => {
  const ctx = context([out(100000n, A)], [out(40000n, A), out(60000n, A)]);
  assert.deepEqual(pick(await bchTransfers.match(ctx, chain), 'wallet_name', 'direction', 'bch_delta', 'tx_fee_bch', 'internal'), [
    ['alice', 'send', '0.00000000', '0.00000000', 'true'],
  ]);
  const patterns = [bchTransfers, tokenTransfers, unaccounted];
  const rows = new Map<string, Row[]>(patterns.map((pattern) => [pattern.name, []]));
  await matchTiers(groupTiers(patterns), ctx, chain, rows);
  dropClaimed(patterns, rows);
  assert.deepEqual([...rows].map(([name, list]) => [name, list.length]), [['bch-transfers', 1], ['token-transfers', 0], ['unaccounted', 0]]);
  // A wallet whose coins only pass through while another one pays the fee has no row, as before.
  const tokens = context([out(1000n, A, 50n), out(5000n, B)], [out(1000n, A, 50n), out(4000n, B)]);
  assert.deepEqual(pick(await bchTransfers.match(tokens, chain), 'wallet_name', 'bch_delta'), [['bob', '-0.00001000']]);
});

test('tokens sent: a token row, and a BCH row for the BCH that goes with them', async () => {
  const ctx = context([out(1000n, A, 500n), out(50000n, A)], [out(1000n, OTHER, 200n), out(1000n, A, 300n), out(48000n, A)]);
  const tokens = await tokenTransfers.match(ctx, chain);
  assert.deepEqual(Object.keys(tokens[0]!), [...tokenTransfers.columns]);
  assert.deepEqual(pick(tokens, 'wallet_name', 'direction', 'token_category', 'token_amount', 'nft_count'), [
    ['alice', 'send', CAT, -200n, 0],
  ]);
  assert.deepEqual(pick(await bchTransfers.match(ctx, chain), 'direction', 'bch_delta'), [['send', '-0.00002000']]);
});

test('an NFT received counts as one NFT', async () => {
  const tokens = await tokenTransfers.match(context([out(5000n, OTHER, undefined, '01')], [out(1000n, A, undefined, '01')]), chain);
  assert.deepEqual(pick(tokens, 'direction', 'token_amount', 'nft_count'), [['receive', 0n, 1]]);
});

test('not a plain transfer: inputs of others next to the wallet, or tokens created or burned', async () => {
  const mixed = context([out(100000n, A), out(100000n, OTHER)], [out(150000n, A)]);
  const burned = context([out(1000n, A, 500n), out(5000n, A)], [out(0n, hexToBin('6a'), 500n), out(5000n, A)]);
  // More of an existing category comes out than went in (as a minting NFT allows).
  const minted = context([out(5000n, A)], [out(1000n, A, 500n)]);
  for (const ctx of [mixed, burned, minted]) {
    assert.deepEqual(await bchTransfers.match(ctx, chain), []);
    assert.deepEqual(await tokenTransfers.match(ctx, chain), []);
    assert.deepEqual(await tokenGenesis.match(ctx, chain), []);
  }
  const reasons = await Promise.all([mixed, burned, minted].map(async (ctx) => (await unaccounted.match(ctx, chain))[0]!.reason));
  assert.deepEqual(reasons, ['inputs from the wallet and from others', 'tokens created or destroyed', 'tokens created or destroyed']);
});

test('unaccounted row: wallets, balance change and the tokens involved', async () => {
  const rows = await unaccounted.match(context([out(100000n, A), out(1000n, OTHER, 70n)], [out(90000n, B, 70n)]), chain);
  assert.deepEqual(Object.keys(rows[0]!), [...unaccounted.columns]);
  assert.deepEqual(pick(rows, 'wallet_name', 'bch_delta', 'tx_fee_bch', 'token_categories'), [
    ['alice+bob', '-0.00010000', '0.00011000', CAT],
  ]);
});

test('token genesis: the new category, what was created and who holds it; other tokens still count as sent', async () => {
  // The category of a new token is the txid of the spent output 0: here the parent, 'aa…'.
  const NEW = 'aa'.repeat(32);
  const created = (sats: bigint, lockingBytecode: Uint8Array, amount: bigint, nft?: string): Output => ({
    lockingBytecode,
    valueSatoshis: sats,
    token: { category: hexToBin(NEW), amount, ...(nft === undefined ? {} : { nft: { capability: 'mutable' as const, commitment: hexToBin(nft) } }) },
  });
  const bcmr = { lockingBytecode: hexToBin('6a0442434d520211220a697066733a2f2f616263'), valueSatoshis: 0n };
  const ctx = context(
    [out(50000n, A), out(1000n, A, 500n)],
    [created(1000n, OTHER, 900n, ''), created(1000n, A, 100n), out(1000n, OTHER, 500n), bcmr, out(47000n, A)],
  );
  const rows = await tokenGenesis.match(ctx, chain);
  assert.deepEqual(Object.keys(rows[0]!), [...tokenGenesis.columns]);
  assert.deepEqual(pick(rows, 'wallet_name', 'token_category', 'token_amount', 'nft_count', 'wallet_token_amount', 'wallet_nft_count', 'bcmr_uri'), [
    ['alice', NEW, 1000n, 1, 100n, 0, 'ipfs://abc'],
  ]);
  assert.match(String(rows[0]!.other_addresses), /^bitcoincash:q\w+$/);
  // The existing token sent along is a transfer; the new one is not "received".
  assert.deepEqual(pick(await tokenTransfers.match(ctx, chain), 'direction', 'token_category', 'token_amount'), [['send', CAT, -500n]]);
  assert.deepEqual(pick(await bchTransfers.match(ctx, chain), 'direction', 'bch_delta'), [['send', '-0.00003000']]);
});

test('no genesis row for a token the wallet did not create itself', async () => {
  const received: Output = { lockingBytecode: A, valueSatoshis: 1000n, token: { category: hexToBin('aa'.repeat(32)), amount: 5n } };
  const ctx = context([out(50000n, OTHER)], [received]);
  assert.deepEqual(await tokenGenesis.match(ctx, chain), []);
  assert.deepEqual(pick(await tokenTransfers.match(ctx, chain), 'direction', 'token_amount'), [['receive', 5n]]);
});

// A pool of someone else that the wallet trades with.
const poolScript = cauldron.scripts('77'.repeat(20))[0]!;
const POOL = poolLockingBytecode(poolScript);
const trade = encodeDataPush(hexToBin(poolScript));

test('swap: BCH for tokens with a pool, one row per token', async () => {
  const ctx = context(
    [out(5000000n, A), out(90000000n, POOL, 1000n)],
    [out(94000000n, POOL, 960n), out(1000n, A, 40n), out(998000n, A)],
    [new Uint8Array(), trade],
  );
  const rows = await poolSwaps.match(ctx, chain);
  assert.deepEqual(Object.keys(rows[0]!), [...poolSwaps.columns]);
  assert.deepEqual(pick(rows, 'wallet_name', 'dex', 'bch_delta', 'token_category', 'token_amount', 'tokens_in_tx', 'pools', 'tx_fee_bch'), [
    ['alice', 'cauldron', '-0.04001000', CAT, 40n, 1, 1, '0.00001000'],
  ]);
  // Its reason in the unaccounted list, had the swap pattern not claimed it.
  assert.equal((await unaccounted.match(ctx, chain))[0]!.reason, 'inputs from the wallet and from others (cauldron pool trade)');
});

test('swap that only moves BCH through pools has one row without token', async () => {
  const ctx = context(
    [out(5000000n, A), out(90000000n, POOL, 1000n), out(80000000n, POOL, 2000n)],
    [out(94000000n, POOL, 960n), out(75990000n, POOL, 2040n), out(5009000n, A)],
    [new Uint8Array(), trade, trade],
  );
  assert.deepEqual(pick(await poolSwaps.match(ctx, chain), 'bch_delta', 'token_category', 'token_amount', 'tokens_in_tx', 'pools'), [
    ['0.00009000', null, null, 0, 2],
  ]);
});

// Olando's issuance fund: the real contract code (public, from github.com/mainnet-pat/olando) with made-up parameters.
const fundCode = readFileSync(new URL('./fixtures/olando-issuance-fund-code.hex', import.meta.url), 'utf8').trim();
const parameter = binToHex(encodeDataPush(hexToBin(`a914${'5e'.repeat(20)}87`)));
const fundSpend = (code: string) => hexToBin('00' + binToHex(encodeDataPush(hexToBin(parameter + parameter + code))));

test('swap through the Olando issuance fund: a swap like any other, named in dex', async () => {
  assert.equal(spendsIssuanceFund(fundSpend(fundCode)), true);
  assert.equal(spendsIssuanceFund(fundSpend(fundCode.slice(2))), false);
  assert.equal(spendsIssuanceFund(trade), false);
  const FUND = hexToBin(`a914${'f0'.repeat(20)}87`);
  const COUNCIL = hexToBin(`a914${'5e'.repeat(20)}87`);
  const spent = [out(1000n, FUND, 1000000n, '0011223344556677'), out(1000n, A), out(90000000n, POOL, 1000n), out(5000000n, A)];
  // 40 bought from the pool, 37 issued by the fund; buyer and council get 38 each.
  const outputs = [out(1000n, FUND, 999963n, '00112233aabbccdd'), out(1000n, COUNCIL, 38n), out(94000000n, POOL, 960n), out(1000n, A, 38n), out(997000n, A)];
  const ctx = context(spent, outputs, [fundSpend(fundCode), new Uint8Array(), trade]);
  assert.deepEqual(pick(await poolSwaps.match(ctx, chain), 'dex', 'bch_delta', 'token_category', 'token_amount', 'pools', 'tx_fee_bch'), [
    ['cauldron+olando', '-0.04003000', CAT, 38n, 1, '0.00002000'],
  ]);
  // The fund counts only as input 0, where its contract puts it.
  const moved = context([spent[1]!, spent[0]!, spent[2]!, spent[3]!], outputs, [new Uint8Array(), fundSpend(fundCode), trade]);
  assert.deepEqual(await poolSwaps.match(moved, chain), []);
});

test('not a swap: no pool, no wallet input, or another party among the inputs', async () => {
  const noPool = context([out(100000n, A)], [out(99000n, OTHER)]);
  const noWallet = context([out(90000000n, POOL, 1000n)], [out(1000n, A, 40n)], [trade]);
  const third = context([out(1n, A), out(90000000n, POOL, 1000n), out(5n, OTHER)], [out(1000n, A, 40n)], [new Uint8Array(), trade]);
  for (const ctx of [noPool, noWallet, third]) assert.deepEqual(await poolSwaps.match(ctx, chain), []);
});

test('tiers: a later tier only sees what earlier tiers left; claimed rows are dropped at the end', async () => {
  const ctx = (txid: string) => ({ txid }) as never;
  const pattern = (name: string, txids: string[], extra: Partial<Pattern> = {}): Pattern => ({
    name,
    columns: ['txid'],
    match: (c) => (txids.includes(c.txid) ? [{ txid: c.txid }] : []),
    ...extra,
  });
  const specific = pattern('specific', ['t1']);
  // Reports t9 while looking at t1, like a loan event found from a later transaction.
  const late: Pattern = { name: 'late', columns: ['txid'], match: (c) => (c.txid === 't1' ? [{ txid: 't9' }] : []) };
  const generic = pattern('generic', ['t1', 't2'], { tier: 1 });
  const rest = pattern('rest', ['t1', 't2', 't3', 't9'], { tier: 2, onlyUnclaimed: true });
  const patterns = [rest, generic, specific, late];
  const tiers = groupTiers(patterns);
  assert.deepEqual(tiers.map((tier) => tier.map((p) => p.name)), [['specific', 'late'], ['generic'], ['rest']]);
  const rows = new Map<string, Row[]>(patterns.map((p) => [p.name, []]));
  for (const txid of ['t9', 't1', 't2', 't3']) await matchTiers(tiers, ctx(txid), chain, rows);
  dropClaimed(patterns, rows);
  const txids = (name: string) => rows.get(name)!.map((row) => row.txid);
  assert.deepEqual(txids('specific'), ['t1']);
  assert.deepEqual(txids('generic'), ['t2']);
  assert.deepEqual(txids('late'), ['t9']);
  assert.deepEqual(txids('rest'), ['t3']);
});
