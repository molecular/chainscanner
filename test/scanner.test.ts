import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beforeCutoff, emptyStats, scanTransactions, spendingOrder } from '../src/scanner.ts';
import { dropFromCutoff } from '../src/tiers.ts';
import type { Row } from '../src/types.ts';
import type { TxContext, XpubEntry } from '../src/types.ts';

const tx = (txid: string, height: number | null, spends: string[] = []): TxContext =>
  ({ txid, height, inputs: spends.map((outpointTxid, index) => ({ index, outpointTxid, outpointIndex: 0 })) }) as TxContext;

test('transactions of one block are put in the order they spend each other', () => {
  const ordered = spendingOrder([
    tx('a', 10, ['c']),
    tx('b', 10),
    tx('c', 10, ['d']),
    tx('d', 10, ['x']),
    tx('e', 11, ['a']),
    tx('f', 11),
  ]);
  assert.deepEqual(
    ordered.map((ctx) => ctx.txid),
    ['d', 'c', 'a', 'b', 'e', 'f'],
  );
});

test('spending order: other blocks are left alone, unconfirmed transactions are ordered too', () => {
  assert.deepEqual(
    spendingOrder([tx('b', 10, ['a']), tx('a', 9)]).map((ctx) => ctx.txid),
    ['b', 'a'],
  );
  assert.deepEqual(
    spendingOrder([tx('n', null, ['m']), tx('m', null)]).map((ctx) => ctx.txid),
    ['m', 'n'],
  );
});

test('cutoff: transactions in blocks from the cutoff time on, and unconfirmed ones, are left out', async () => {
  // Block times need not rise with the height.
  const times = new Map([[10, 1000], [11, 2000], [12, 1990], [13, 2500]]);
  const kept = await beforeCutoff(
    [{ txid: 'a', height: 10 }, { txid: 'b', height: 11 }, { txid: 'c', height: 12 }, { txid: 'd', height: 13 }, { txid: 'e', height: 0 }, { txid: 'f', height: -1 }],
    async (height) => times.get(height)!,
    2000,
  );
  assert.deepEqual(kept.map((tx) => tx.txid), ['a', 'c']);
});

test('cutoff: rows of later events and rows without a time are dropped', () => {
  const at = (seconds: number | null): Row => ({ txid: 'x', timestamp: seconds === null ? null : new Date(seconds * 1000).toISOString() });
  const rows = new Map<string, Row[]>([
    ['one', [at(1999), at(2000), at(null), at(5)]],
    ['two', []],
  ]);
  dropFromCutoff(rows, 2000);
  assert.deepEqual(rows.get('one'), [at(1999), at(5)]);
  assert.deepEqual(rows.get('two'), []);
});

test('an address wallet is asked for exactly its addresses, an xpub wallet up to the gap limit', async () => {
  // Made-up data: two addresses of one wallet, and the master key of BIP32 test vector 2. Nothing has a history.
  const entries = [
    { xpub: 'bitcoincash:qzs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5y2hnh7c8y', walletName: 'old', type: 'address' },
    { xpub: 'bitcoincash:qzg6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5y2uhfq2gc', walletName: 'old', type: 'address' },
  ];
  const asked: string[] = [];
  const electrum = { history: async (address: string) => (asked.push(address), []) } as unknown as Parameters<typeof scanTransactions>[1];
  const scan = (list: XpubEntry[]) =>
    scanTransactions(list, electrum, async () => 0, { transaction: async () => { throw new Error('nothing to fetch'); }, prefetch: async () => {} }, { gapLimit: 5, concurrency: 2 }, emptyStats());
  for await (const _ of scan(entries)) assert.fail('no transactions expected');
  assert.deepEqual(asked, entries.map((entry) => entry.xpub));

  asked.length = 0;
  const M = 'xpub661MyMwAqRbcFW31YEwpkMuc5THy2PSt5bDMsktWQcFF8syAmRUapSCGu8ED9W6oDMSgv6Zz8idoc4a6mr8BDzTJY47LJhkJ8UB7WEGuduB';
  for await (const _ of scan([{ xpub: M, walletName: 'hd', type: 'ec' }])) assert.fail('no transactions expected');
  assert.equal(asked.length, 10); // 5 on each of the two chains

  // A gap limit of its own for a wallet goes before the one of the config.
  asked.length = 0;
  for await (const _ of scan([{ xpub: M, walletName: 'hd', type: 'ec', gapLimit: 8 }])) assert.fail('no transactions expected');
  assert.equal(asked.length, 16);
});

test('a transaction read from the cache decodes to the same as with the library, and bad hex is refused', async () => {
  const { readFileSync } = await import('node:fs');
  const { decodeTransactionBCH, hexToBin } = await import('@bitauth/libauth');
  const { decodeTx } = await import('../src/context.ts');
  const file = new URL('./fixtures/1fce72683f983f51197acabae7d7fd949dac8a94184e177484bac0248f9543ec_pool_creation.txn', import.meta.url);
  const { hex } = JSON.parse(readFileSync(file, 'utf8')) as { hex: string };
  assert.deepEqual(decodeTx(hex), decodeTransactionBCH(hexToBin(hex)));
  assert.throws(() => decodeTx(`${hex.slice(0, 10)}zz${hex.slice(12)}`), /cannot decode transaction/);
  assert.throws(() => decodeTx(hex.slice(0, -1)), /cannot decode transaction/);
});
