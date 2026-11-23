import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { binToHex, encodeDataPush, encodeTransactionBCH, hashTransactionUiOrder, hexToBin } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import { poolLockingBytecode, poolScript } from '../src/cauldron.ts';
import { buildContext, decodeTx } from '../src/context.ts';
import { cauldronPoolCreations } from '../src/patterns/cauldron-pool-creations.ts';
import { cauldronPoolWithdrawals } from '../src/patterns/cauldron-pool-withdrawals.ts';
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
    addressHistory: async () => Object.keys(txs),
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
function trade(from: { txid: string; vout: number }, sats: bigint, tokens: bigint): TransactionBCH {
  return {
    version: 2,
    locktime: 0,
    inputs: [
      {
        outpointTransactionHash: hexToBin(from.txid),
        outpointIndex: from.vout,
        sequenceNumber: 0,
        unlockingBytecode: encodeDataPush(poolScript(OWNER)),
      },
    ],
    outputs: [
      {
        lockingBytecode: poolLockingBytecode(OWNER),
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
  const rows = await cauldronPoolCreations.match(context(creationHex, CREATION), chain);
  assert.deepEqual(
    rows.map((r) => [r.pool_vout, r.bch, r.token_amount]),
    [
      [0, '37.71701387', 1222707087n],
      [1, '37.71701387', 1222707087n],
      [2, '17.10738531', 554585825n],
    ],
  );
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), [...cauldronPoolCreations.columns]);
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
  assert.deepEqual(await cauldronPoolWithdrawals.match(context(creationHex, CREATION), chain), []);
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
  assert.deepEqual(await cauldronPoolCreations.match(context(misspelledHex, 'ff'.repeat(32)), chain), []);

  // Marker and owner pushed in a script that is not an OP_RETURN.
  const elsewhere = tx.outputs
    .filter((output) => !isOpReturn(output.lockingBytecode))
    .concat({ lockingBytecode: hexToBin(`0653554d4d4f4e14${OWNER}`), valueSatoshis: 0n });
  const elsewhereHex = binToHex(encodeTransactionBCH({ ...tx, outputs: elsewhere }));
  assert.deepEqual(await cauldronPoolCreations.match(context(elsewhereHex, 'ee'.repeat(32)), chain), []);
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
  const rows = await cauldronPoolWithdrawals.match(ctx, chain);
  assert.deepEqual(rows, [
    {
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
  assert.deepEqual(Object.keys(rows[0]!), [...cauldronPoolWithdrawals.columns]);
  assert.deepEqual(warnings, []);
  // A withdrawal is not a creation.
  assert.deepEqual(await cauldronPoolCreations.match(ctx, chain), []);
});

test('pool withdrawal: a trail that does not end in a creation is reported, not guessed', async () => {
  const lastTrade = '4a2c3b017d10897cd8a899435eecea2d224203dad829f9d77f7423a2cb9d97ca';
  const unrelated = 'bb'.repeat(32);
  const funding: TransactionBCH = { ...trade({ txid: 'cc'.repeat(32), vout: 0 }, 1n, 1n) };
  funding.inputs[0]!.unlockingBytecode = hexToBin('00'); // not a pool spend, and no SUMMON output
  const txs = { [unrelated]: funding, [lastTrade]: trade({ txid: unrelated, vout: 0 }, 1821390124n, 2558486617n) };
  const { chain, warnings } = fakeChain(txs);
  const rows = await cauldronPoolWithdrawals.match(context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs))), chain);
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
  const first = await cauldronPoolWithdrawals.match(ctx, chain);
  assert.deepEqual(fetched, [lastTrade, CREATION]);
  assert.deepEqual([...memos.keys()], [`cauldron-pool-origin.${lastTrade}-0`]);
  assert.deepEqual(await cauldronPoolWithdrawals.match(ctx, chain), first);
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
  await cauldronPoolWithdrawals.match(context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs))), chain);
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
  const rows = await cauldronPoolWithdrawals.match(context(withdrawalHex, WITHDRAWAL, new Map(Object.entries(txs))), chain);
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
  assert.deepEqual(await cauldronPoolWithdrawals.match(ctx, chain), []);
});
