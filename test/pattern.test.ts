import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { binToHex, encodeDataPush, encodeTransactionBCH, hashTransactionUiOrder, hexToBin } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import { buildContext, decodeTx } from '../src/context.ts';
import { poolCreationsPattern as poolCreations, poolWithdrawalsPattern as poolWithdrawals } from '../src/patterns/index.ts';
import { cauldron, guanaco, poolLockingBytecode } from '../src/protocols/pools.ts';
import type { ChainAccess } from '../src/types.ts';

const CREATION = '1fce72683f983f51197acabae7d7fd949dac8a94184e177484bac0248f9543ec';
const WITHDRAWAL = '20207afa5d59164f568bb31840a0f528455e105410f39a8d8563b38622d0a85c';
const OWNER = 'd42e6afeed45b52cf51a77123799ab479bc7cbc6';
const CATEGORY = '7fa887fd4eac015478b95392c4984721fbe3060223c30b342d43cc06817f07f6';

const load = (file: string) =>
  (JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')) as { hex: string }).hex;
const creationHex = load(`${CREATION}_pool_creation.txn`);
const withdrawalHex = load(`${WITHDRAWAL}_pool_withdrawal.txn`);

const block = { height: 900000, timestamp: 1700000000 };
const context = (hex: string, txid: string, parents = new Map<string, TransactionBCH>()) =>
  buildContext(txid, decodeTx(hex), block, parents, new Map());

/** Chain access backed by a fixed set of transactions; collects warnings and records what was asked for. */
function fakeChain(txs: Record<string, TransactionBCH> = {}) {
  const warnings: string[] = [];
  const fetched: string[] = [];
  const prefetched: string[][] = [];
  const memos = new Map<string, string>();
  const chain: ChainAccess = {
    async transaction(txid) {
      const tx = txs[txid];
      if (!tx) throw new Error(`unexpected fetch of ${txid}`);
      fetched.push(txid);
      return tx;
    },
    block: async () => null,
    addressHistory: async () => Object.keys(txs),
    unspent: async () => [],
    prefetch: async (txids) => void prefetched.push([...txids]),
    async memo<T>(key: string, compute: () => Promise<T | undefined>) {
      const stored = memos.get(key);
      if (stored !== undefined) return JSON.parse(stored) as T;
      const value = await compute();
      if (value !== undefined) memos.set(key, JSON.stringify(value));
      return value;
    },
    warn: (message) => void warnings.push(message),
  };
  return { chain, warnings, fetched, prefetched, memos };
}

/** A trade: spends the pool at `from` through the contract's trade branch and recreates it at output 0. */
function trade(
  from: { txid: string; vout: number },
  sats: bigint,
  tokens: bigint,
  script = cauldron.scripts(OWNER)[0]!,
): TransactionBCH {
  return {
    version: 2,
    locktime: 0,
    inputs: [
      {
        outpointTransactionHash: hexToBin(from.txid),
        outpointIndex: from.vout,
        sequenceNumber: 0,
        unlockingBytecode: encodeDataPush(hexToBin(script)),
      },
    ],
    outputs: [
      {
        lockingBytecode: poolLockingBytecode(script),
        valueSatoshis: sats,
        token: { category: hexToBin(CATEGORY), amount: tokens },
      },
    ],
  };
}

test('fixtures decode to the txids in their filenames', () => {
  assert.equal(binToHex(hashTransactionUiOrder(hexToBin(creationHex))), CREATION);
  assert.equal(binToHex(hashTransactionUiOrder(hexToBin(withdrawalHex))), WITHDRAWAL);
});

test('pool creation: one row per pool', async () => {
  const { chain, warnings } = fakeChain();
  const rows = await poolCreations.match(context(creationHex, CREATION), chain);
  assert.deepEqual(
    rows.map((r) => [r.pool_vout, r.bch, r.token_amount]),
    [
      [0, '37.71701387', 1222707087n],
      [1, '37.71701387', 1222707087n],
      [2, '17.10738531', 554585825n],
    ],
  );
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), [...poolCreations.columns]);
    assert.equal(row.txid, CREATION);
    assert.equal(row.owner_pkh, OWNER);
    assert.equal(row.token_category, CATEGORY);
    assert.equal(row.pool_address, 'bitcoincash:pwqadfya84ep089a4k3nvarxka9z88au7vredggtqkcrumcs4r8hqg8njeanj');
    assert.equal(row.pools_in_tx, 3);
    assert.equal(row.timestamp, '2023-11-14T22:13:20.000Z');
    assert.equal(row.tx_fee_bch, null); // inputs were not resolved here
  }
  assert.deepEqual(warnings, []);
  // A creation is not a withdrawal.
  assert.deepEqual(await poolWithdrawals.match(context(creationHex, CREATION), chain), []);
});

test('pool creation: marker must be exactly SUMMON, inside an OP_RETURN', async () => {
  const { chain } = fakeChain();
  const tx = decodeTx(creationHex);
  const isOpReturn = (bytecode: Uint8Array) => bytecode[0] === 0x6a;

  const misspelled = tx.outputs.map((output) =>
    isOpReturn(output.lockingBytecode)
      ? { ...output, lockingBytecode: hexToBin(binToHex(output.lockingBytecode).replace('53554d4d4f4e', '53554d4d4f4d')) }
      : output,
  );
  const misspelledHex = binToHex(encodeTransactionBCH({ ...tx, outputs: misspelled }));
  assert.notEqual(misspelledHex, creationHex);
  assert.deepEqual(await poolCreations.match(context(misspelledHex, 'ff'.repeat(32)), chain), []);

  // Marker and owner pushed in a script that is not an OP_RETURN.
  const elsewhere = tx.outputs
    .filter((output) => !isOpReturn(output.lockingBytecode))
    .concat({ lockingBytecode: hexToBin(`0653554d4d4f4e14${OWNER}`), valueSatoshis: 0n });
  const elsewhereHex = binToHex(encodeTransactionBCH({ ...tx, outputs: elsewhere }));
  assert.deepEqual(await poolCreations.match(context(elsewhereHex, 'ee'.repeat(32)), chain), []);
});

test('pool withdrawal: traced back through trades to its creation', async () => {
  // The fixture spends output 0 of this transaction; stand in two trades between it and the creation.
  const lastTrade = '4a2c3b017d10897cd8a899435eecea2d224203dad829f9d77f7423a2cb9d97ca';
  const firstTrade = 'aa'.repeat(32);
  const txs = {
    [CREATION]: decodeTx(creationHex),
    [firstTrade]: trade({ txid: CREATION, vout: 1 }, 3000000000n, 1540000000n),
    [lastTrade]: trade({ txid: firstTrade, vout: 0 }, 1821390124n, 2558486617n),
  };
  const { chain, warnings } = fakeChain(txs);
  const ctx = context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs)));
  const rows = await poolWithdrawals.match(ctx, chain);
  assert.deepEqual(rows, [
    {
      dex: 'cauldron',
      txid: WITHDRAWAL,
      height: 900000,
      timestamp: '2023-11-14T22:13:20.000Z',
      wallet_name: '',
      input_index: 0,
      pool_address: 'bitcoincash:pwqadfya84ep089a4k3nvarxka9z88au7vredggtqkcrumcs4r8hqg8njeanj',
      owner_pkh: OWNER,
      bch: '18.21390124',
      token_category: CATEGORY,
      token_amount: 2558486617n,
      creation_txid: CREATION,
      creation_vout: 1,
      trades_since_creation: 2,
      tx_fee_bch: '0.00000327',
      pools_in_tx: 1,
    },
  ]);
  assert.deepEqual(Object.keys(rows[0]!), [...poolWithdrawals.columns]);
  assert.deepEqual(warnings, []);
  // A withdrawal is not a creation.
  assert.deepEqual(await poolCreations.match(ctx, chain), []);
});

test('pool withdrawal: a trail that does not end in a creation is reported, not guessed', async () => {
  const lastTrade = '4a2c3b017d10897cd8a899435eecea2d224203dad829f9d77f7423a2cb9d97ca';
  const unrelated = 'bb'.repeat(32);
  const funding: TransactionBCH = { ...trade({ txid: 'cc'.repeat(32), vout: 0 }, 1n, 1n) };
  funding.inputs[0]!.unlockingBytecode = hexToBin('00'); // not a pool spend, and no SUMMON output
  const txs = { [unrelated]: funding, [lastTrade]: trade({ txid: unrelated, vout: 0 }, 1821390124n, 2558486617n) };
  const { chain, warnings } = fakeChain(txs);
  const rows = await poolWithdrawals.match(context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs))), chain);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.creation_txid, null);
  assert.equal(rows[0]!.creation_vout, null);
  assert.equal(warnings.length, 1);
});

test('pool withdrawal: a found creation is stored and the trail not walked again', async () => {
  const lastTrade = '4a2c3b017d10897cd8a899435eecea2d224203dad829f9d77f7423a2cb9d97ca';
  const txs = { [CREATION]: decodeTx(creationHex), [lastTrade]: trade({ txid: CREATION, vout: 1 }, 1821390124n, 2558486617n) };
  const { chain, fetched, prefetched, memos } = fakeChain(txs);
  const ctx = context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs)));
  const first = await poolWithdrawals.match(ctx, chain);
  assert.deepEqual(fetched, [lastTrade, CREATION]);
  assert.deepEqual([...memos.keys()], [`cauldron-pool-origin.${lastTrade}-0`]);
  assert.deepEqual(await poolWithdrawals.match(ctx, chain), first);
  assert.equal(fetched.length, 2);
  // A short trail is not worth a bulk download.
  assert.deepEqual(prefetched, []);
});

test('pool withdrawal: an unresolved trail is not stored', async () => {
  const lastTrade = '4a2c3b017d10897cd8a899435eecea2d224203dad829f9d77f7423a2cb9d97ca';
  const funding = trade({ txid: 'cc'.repeat(32), vout: 0 }, 1n, 1n);
  funding.inputs[0]!.unlockingBytecode = hexToBin('00');
  const txs = { ['bb'.repeat(32)]: funding, [lastTrade]: trade({ txid: 'bb'.repeat(32), vout: 0 }, 1821390124n, 2558486617n) };
  const { chain, memos } = fakeChain(txs);
  await poolWithdrawals.match(context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs))), chain);
  assert.equal(memos.size, 0);
});

test('pool withdrawal: a long trail is downloaded in bulk, once', async () => {
  const lastTrade = '4a2c3b017d10897cd8a899435eecea2d224203dad829f9d77f7423a2cb9d97ca';
  const id = (n: number) => n.toString(16).padStart(64, '0');
  const txs: Record<string, TransactionBCH> = { [CREATION]: decodeTx(creationHex) };
  const TRADES = 120;
  for (let n = 1; n < TRADES; n++) {
    txs[id(n)] = trade(n === 1 ? { txid: CREATION, vout: 1 } : { txid: id(n - 1), vout: 0 }, 3000000000n, 1540000000n);
  }
  txs[lastTrade] = trade({ txid: id(TRADES - 1), vout: 0 }, 1821390124n, 2558486617n);
  const { chain, prefetched } = fakeChain(txs);
  const rows = await poolWithdrawals.match(context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs))), chain);
  assert.equal(rows[0]!.creation_txid, CREATION);
  assert.equal(rows[0]!.trades_since_creation, TRADES);
  assert.equal(prefetched.length, 1);
  assert.equal(prefetched[0]!.length, Object.keys(txs).length);
});

test('a trade of a pool is not a withdrawal', async () => {
  const { chain } = fakeChain();
  const parent = trade({ txid: CREATION, vout: 1 }, 3000000000n, 1540000000n);
  const tx = trade({ txid: 'aa'.repeat(32), vout: 0 }, 2900000000n, 1600000000n);
  const ctx = buildContext('dd'.repeat(32), tx, block, new Map([['aa'.repeat(32), parent]]), new Map());
  assert.deepEqual(await poolWithdrawals.match(ctx, chain), []);
});

// Guanaco: made-up transactions with a made-up owner; the contract bytes are the real ones.
const G_OWNER = '11'.repeat(20);
const G_SCRIPT_5_10000 =
  `746376a914${G_OWNER}88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0cc9490559502102796765a96c48cc09476cc5279a269` +
  'cd1976a914748e3dffdc1ab726e8d7d8d381e56034871fe62388ac8894c0c6c0d095c0cc527994c0d395a17768';
const G_CREATION = 'a1'.repeat(32);
const G_TRADE = 'a2'.repeat(32);
const G_WITHDRAWAL = 'a3'.repeat(32);
const guanacoMarker = { lockingBytecode: hexToBin(`6a064755414e414314${G_OWNER}`), valueSatoshis: 0n };
const guanacoCreation = (script: string): TransactionBCH => {
  const tx = trade({ txid: 'a0'.repeat(32), vout: 0 }, 7452083333n, 2500000n, script);
  tx.inputs[0]!.unlockingBytecode = hexToBin('00');
  tx.outputs.push(guanacoMarker);
  return tx;
};

test('guanaco: the fee variants seen on chain are pool scripts of their owner', () => {
  const scripts = guanaco.scripts(G_OWNER);
  for (const fee of ['021027', '5595021027', '539502e803']) {
    const script = scripts.find((candidate) => candidate.includes(`c0cc9490${fee}`));
    assert.ok(script, fee);
    assert.equal(guanaco.scriptOwner(script), G_OWNER);
  }
  assert.ok(scripts.includes(G_SCRIPT_5_10000));
  assert.equal(new Set(scripts).size, scripts.length);
  // The two exchanges do not recognise each other's contracts.
  assert.equal(cauldron.scriptOwner(G_SCRIPT_5_10000), undefined);
  assert.equal(guanaco.scriptOwner(cauldron.scripts(G_OWNER)[0]!), undefined);
});

test('guanaco pool creation: GUANAC marker plus a pool of any known fee', async () => {
  const { chain, warnings } = fakeChain();
  const ctx = buildContext(G_CREATION, guanacoCreation(G_SCRIPT_5_10000), block, new Map(), new Map());
  const rows = await poolCreations.match(ctx, chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...poolCreations.columns]);
  assert.deepEqual(
    [rows[0]!.pool_vout, rows[0]!.owner_pkh, rows[0]!.bch, rows[0]!.token_amount, rows[0]!.pools_in_tx],
    [0, G_OWNER, '74.52083333', 2500000n, 1],
  );
  assert.equal(rows[0]!.dex, 'guanaco');
  assert.deepEqual(warnings, []);
});

test('guanaco pool creation: tokens sent to an unknown contract are reported, not booked', async () => {
  const { chain, warnings } = fakeChain();
  const unknownFee = G_SCRIPT_5_10000.replace('c0cc94905595021027', 'c0cc94905595024e20');
  const ctx = buildContext(G_CREATION, guanacoCreation(unknownFee), block, new Map(), new Map());
  assert.deepEqual(await poolCreations.match(ctx, chain), []);
  assert.equal(warnings.length, 2);
});

test('guanaco pool withdrawal: traced back through a trade to its creation', async () => {
  const txs = {
    [G_CREATION]: guanacoCreation(G_SCRIPT_5_10000),
    [G_TRADE]: trade({ txid: G_CREATION, vout: 0 }, 9823512989n, 1901513n, G_SCRIPT_5_10000),
  };
  const withdrawal = trade({ txid: G_TRADE, vout: 0 }, 9823511807n, 1901513n, G_SCRIPT_5_10000);
  withdrawal.inputs[0]!.unlockingBytecode = Uint8Array.from([
    ...encodeDataPush(new Uint8Array(65)),
    ...encodeDataPush(new Uint8Array(33)),
    ...encodeDataPush(hexToBin(G_SCRIPT_5_10000)),
  ]);
  const { chain, warnings, memos } = fakeChain(txs);
  const ctx = buildContext(G_WITHDRAWAL, withdrawal, block, new Map(Object.entries(txs)), new Map());
  const rows = await poolWithdrawals.match(ctx, chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0]!.owner_pkh, rows[0]!.bch, rows[0]!.token_amount, rows[0]!.creation_txid, rows[0]!.creation_vout],
    [G_OWNER, '98.23512989', 1901513n, G_CREATION, 0],
  );
  assert.equal(rows[0]!.trades_since_creation, 1);
  assert.deepEqual([...memos.keys()], [`guanaco-pool-origin.${G_TRADE}-0`]);
  assert.equal(rows[0]!.dex, 'guanaco');
  assert.deepEqual(warnings, []);
});

// Guanaco: the real example transactions.
const GF_CREATION = '5f1c307afe2e6b19fe43d4bada65e3d03d7120b968b2fe815cff753267f81173';
const GF_WITHDRAWAL = 'f4b664e2b05d1752b5a921e34c3b4ac19ca4f662f7d96fb201ab335f5a406d62';
const GF_OWNER = 'ab0de1203d427481b247faa0b434af9fd49a3ee8';
const GF_POOL = 'bitcoincash:pdep6q7wxaht888ygf4yx532juj600n6wyspq8x748t7h7ej382skahva7dsh';
const gfCreationHex = load(`${GF_CREATION}_guanaco_pusd_pool_creation.txn`);
const gfWithdrawalHex = load(`${GF_WITHDRAWAL}_guanaco_pusd_pool_withdrawal.txn`);

test('guanaco fixtures: creation and the withdrawal traced back to it', async () => {
  assert.equal(binToHex(hashTransactionUiOrder(hexToBin(gfCreationHex))), GF_CREATION);
  assert.equal(binToHex(hashTransactionUiOrder(hexToBin(gfWithdrawalHex))), GF_WITHDRAWAL);

  // The withdrawal spends output 0 of this transaction; stand in one trade between it and the creation.
  const lastTrade = '09d8c3707562e0d1a1bf4834d25cdf7bb6d1993ee3ef54ea61a10f6c08715504';
  const script = G_SCRIPT_5_10000.replace(G_OWNER, GF_OWNER);
  const txs = {
    [GF_CREATION]: decodeTx(gfCreationHex),
    [lastTrade]: trade({ txid: GF_CREATION, vout: 0 }, 9823512989n, 1901513n, script),
  };
  const { chain, warnings } = fakeChain(txs);

  const created = await poolCreations.match(context(gfCreationHex, GF_CREATION), chain);
  assert.equal(created.length, 1);
  assert.deepEqual(
    [created[0]!.pool_vout, created[0]!.pool_address, created[0]!.owner_pkh, created[0]!.bch, created[0]!.token_amount],
    [0, GF_POOL, GF_OWNER, '74.52083333', 2500000n],
  );

  const ctx = context(gfWithdrawalHex, GF_WITHDRAWAL, new Map(Object.entries(txs)));
  const withdrawn = await poolWithdrawals.match(ctx, chain);
  assert.equal(withdrawn.length, 1);
  const row = withdrawn[0]!;
  assert.deepEqual(
    [row.pool_address, row.owner_pkh, row.bch, row.token_amount, row.creation_txid, row.creation_vout, row.tx_fee_bch],
    [GF_POOL, GF_OWNER, '98.23512989', 1901513n, GF_CREATION, 0, '0.00000382'],
  );
  assert.deepEqual([created[0]!.dex, row.dex], ['guanaco', 'guanaco']);
  assert.deepEqual(warnings, []);
});

test('pools on two exchanges created in one transaction count together', async () => {
  const { chain, warnings } = fakeChain();
  const tx = guanacoCreation(G_SCRIPT_5_10000);
  const cauldronScript = cauldron.scripts(G_OWNER)[0]!;
  tx.outputs.push(
    { lockingBytecode: hexToBin(`6a0653554d4d4f4e14${G_OWNER}`), valueSatoshis: 0n },
    { lockingBytecode: poolLockingBytecode(cauldronScript), valueSatoshis: 5n, token: { category: hexToBin(CATEGORY), amount: 7n } },
  );
  const rows = await poolCreations.match(buildContext(G_CREATION, tx, block, new Map(), new Map()), chain);
  assert.deepEqual(
    rows.map((row) => [row.dex, row.pool_vout, row.pools_in_tx]),
    [
      ['guanaco', 0, 2],
      ['cauldron', 3, 2],
    ],
  );
  assert.deepEqual(warnings, []);
});
