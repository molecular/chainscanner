import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { PUSD_CATEGORIES, loanDebt, loanEvent } from '../src/paryon.ts';
import { paryonLoanChanges, paryonLoanCreations } from '../src/patterns/index.ts';
import type { ChainAccess } from '../src/types.ts';

// Made-up transactions in the layout the Paryon contracts enforce.
const PUSD_CATEGORY = PUSD_CATEGORIES[1]!;
const LOAN_ID = '1d'.repeat(32);
const BORROW = 'b0'.repeat(32);
const block = { height: 950000, timestamp: 1700000000 };
const contract = hexToBin(`aa20${'cc'.repeat(32)}87`);
const wallet = hexToBin(`76a914${'11'.repeat(20)}88ac`);

type Capability = 'none' | 'mutable' | 'minting';
const out = (sats: bigint, lockingBytecode = wallet): Output => ({ lockingBytecode, valueSatoshis: sats });
const nft = (category: string, capability: Capability, commitment: string, sats = 1000n, amount = 0n): Output => ({
  lockingBytecode: contract,
  valueSatoshis: sats,
  token: { category: hexToBin(category), amount, nft: { capability, commitment: hexToBin(commitment) } },
});
const pusd = (amount: bigint, lockingBytecode = wallet): Output => ({
  lockingBytecode,
  valueSatoshis: 1000n,
  token: { category: hexToBin(PUSD_CATEGORY), amount },
});
/** Loan state: 0x01, debt (6 bytes LE), then 20 bytes this tool does not read. */
const loan = (sats: bigint, debt: bigint) =>
  nft(PUSD_CATEGORY, 'mutable', `01${debt.toString(16).padStart(12, '0').match(/../g)!.reverse().join('')}${'00'.repeat(20)}`, sats);
const sidecar = () => nft(LOAN_ID, 'none', '01');
const fn = (code: string) => nft(PUSD_CATEGORY, 'none', code);
const price = () => nft(PUSD_CATEGORY, 'mutable', '00f8d518003cac0000');
const borrowing = (supply: bigint) => nft(PUSD_CATEGORY, 'minting', '07000000', 1000n, supply);
const key = () => ({ ...nft(LOAN_ID, 'minting', ''), lockingBytecode: wallet });
const burn = (amount: bigint) => pusd(amount, hexToBin('6a'));

/** A transaction spending output n of `parents[n]` at input n, in order. */
function spend(parents: [string, number][], outputs: Output[]): TransactionBCH {
  return {
    version: 2,
    locktime: 0,
    inputs: parents.map(([txid, vout]) => ({
      outpointTransactionHash: hexToBin(txid),
      outpointIndex: vout,
      sequenceNumber: 0,
      unlockingBytecode: new Uint8Array(),
    })),
    outputs,
  };
}

const borrowTx = spend(
  [['a0'.repeat(32), 0]],
  [
    borrowing(900n),
    price(),
    loan(41000000000n, 10000000n),
    sidecar(),
    out(56699628n, contract),
    key(),
    pusd(10000000n),
    out(5000n),
  ],
);
const borrowParents = new Map([['a0'.repeat(32), spend([], [borrowing(10000900n)])]]);

function fakeChain(txs: Record<string, TransactionBCH>) {
  const warnings: string[] = [];
  const chain: ChainAccess = {
    async transaction(txid) {
      const tx = txs[txid];
      if (!tx) throw new Error(`unexpected fetch of ${txid}`);
      return tx;
    },
    addressHistory: async () => [],
    prefetch: async () => {},
    memo: async (_key, compute) => compute(),
    warn: (message) => void warnings.push(message),
  };
  return { chain, warnings };
}

/** `tx` with its inputs resolved from `txs`, as the scanner would hand it to a pattern. */
const context = (txid: string, tx: TransactionBCH, txs: Record<string, TransactionBCH>) =>
  buildContext(txid, tx, block, new Map(Object.entries(txs)), new Map());

test('loan state: debt is read from the commitment, other NFTs are not loans', () => {
  assert.equal(loanDebt(loan(1n, 10000000n)), 10000000n);
  assert.equal(loanDebt(loan(1n, 0xffffffffffffn)), 0xffffffffffffn);
  assert.equal(loanDebt(price()), undefined);
  assert.equal(loanDebt(nft(LOAN_ID, 'mutable', `01${'00'.repeat(26)}`)), undefined);
  assert.equal(loanDebt(pusd(5n)), undefined);
  assert.equal(loanEvent(borrowTx.outputs, 2), 'borrow');
  assert.equal(loanEvent(borrowTx.outputs, 0), undefined);
});

test('loan creation: collateral, debt, loan id and borrowing fee', async () => {
  const { chain, warnings } = fakeChain({});
  const ctx = buildContext(BORROW, borrowTx, block, borrowParents, new Map());
  const rows = await paryonLoanCreations.match(ctx, chain);
  // The made-up transaction is not funded, so its fee is not checked.
  assert.deepEqual(rows.map(({ tx_fee_bch, ...rest }) => rest), [
    {
      txid: BORROW,
      height: 950000,
      timestamp: '2023-11-14T22:13:20.000Z',
      wallet_name: '',
      loan_vout: 2,
      loan_id: LOAN_ID,
      collateral_bch: '410.00000000',
      token_category: PUSD_CATEGORY,
      token_amount: 10000000n,
      borrowing_fee_bch: '0.56699628',
    },
  ]);
  assert.deepEqual(Object.keys(rows[0]!), [...paryonLoanCreations.columns]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(await paryonLoanChanges.match(ctx, chain), []);
});

test('the Borrowing contract moving to a new period creates no loan', async () => {
  const { chain, warnings } = fakeChain({});
  const tx = spend([['a0'.repeat(32), 0]], [borrowing(10000900n), out(5000n)]);
  assert.deepEqual(await paryonLoanCreations.match(buildContext('b1'.repeat(32), tx, block, borrowParents, new Map()), chain), []);
  assert.deepEqual(warnings, []);
});

const managed = (outputs: Output[], from: [string, number] = [BORROW, 2]) =>
  spend(
    [
      ['e0'.repeat(32), 0],
      from,
      [from[0], from[1] + 1],
      ['e1'.repeat(32), 0],
      [BORROW, 5],
      [BORROW, 6],
    ],
    outputs,
  );
const helpers = { ['e0'.repeat(32)]: spend([], [price()]), ['e1'.repeat(32)]: spend([], [fn('02')]) };

test('full repayment closes the loan and returns the collateral', async () => {
  const txs = { ...helpers, [BORROW]: borrowTx };
  const { chain, warnings } = fakeChain(txs);
  const tx = managed([price(), fn('02'), burn(10000000n), nft(PUSD_CATEGORY, 'mutable', '', 0n), out(41000002280n)]);
  const rows = await paryonLoanChanges.match(context('c1'.repeat(32), tx, txs), chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...paryonLoanChanges.columns]);
  const { txid, height, timestamp, wallet_name, tx_fee_bch, ...rest } = rows[0]!;
  assert.deepEqual(rest, {
    input_index: 1,
    loan_id: LOAN_ID,
    token_category: PUSD_CATEGORY,
    repaid_token_amount: 10000000n,
    debt_before: 10000000n,
    debt_after: 0n,
    collateral_before_bch: '410.00000000',
    collateral_after_bch: '0.00000000',
    closed: 'true',
    previous_txid: BORROW,
    previous_event: 'borrow',
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(await paryonLoanCreations.match(context('c1'.repeat(32), tx, txs), chain), []);
});

const partial = managed([price(), loan(30000000000n, 6000000n), sidecar(), fn('02'), key(), burn(4000000n), out(11000000000n)]);

test('partial repayment with collateral taken out keeps the loan open', async () => {
  const txs = { ...helpers, [BORROW]: borrowTx };
  const { chain, warnings } = fakeChain(txs);
  const rows = await paryonLoanChanges.match(context('c2'.repeat(32), partial, txs), chain);
  const row = rows[0]!;
  assert.deepEqual(
    [row.repaid_token_amount, row.debt_before, row.debt_after, row.collateral_before_bch, row.collateral_after_bch, row.closed],
    [4000000n, 10000000n, 6000000n, '410.00000000', '300.00000000', 'false'],
  );
  assert.deepEqual(warnings, []);
});

test('a change after an earlier change by the owner is linked to it', async () => {
  const PARTIAL = 'c2'.repeat(32);
  const txs = { ...helpers, [BORROW]: borrowTx, [PARTIAL]: partial };
  const { chain, warnings } = fakeChain(txs);
  const close = managed([price(), fn('02'), burn(6000000n), nft(PUSD_CATEGORY, 'mutable', '', 0n), out(30000000000n)], [PARTIAL, 1]);
  const rows = await paryonLoanChanges.match(context('c3'.repeat(32), close, txs), chain);
  assert.deepEqual(
    [rows[0]!.previous_txid, rows[0]!.previous_event, rows[0]!.debt_before, rows[0]!.closed],
    [PARTIAL, 'manage', 6000000n, 'true'],
  );
  assert.deepEqual(warnings, []);
});

test('interest taken by others before a change is named and warned about', async () => {
  const INTEREST = 'd7'.repeat(32);
  // payInterest: the loan is recreated at output 1 with less collateral.
  const interest = spend([], [price(), loan(40900000000n, 10000000n), sidecar(), fn('07'), out(100000000n, contract)]);
  const txs = { ...helpers, [INTEREST]: interest };
  const { chain, warnings } = fakeChain(txs);
  const close = managed([price(), fn('02'), burn(10000000n), nft(PUSD_CATEGORY, 'mutable', '', 0n), out(40900000000n)], [INTEREST, 1]);
  const rows = await paryonLoanChanges.match(context('c4'.repeat(32), close, { ...txs, [BORROW]: borrowTx }), chain);
  assert.deepEqual([rows[0]!.previous_event, rows[0]!.collateral_before_bch], ['payInterest', '409.00000000']);
  assert.equal(warnings.length, 1);
});

test('other loan functions in a wallet transaction are warned about, an interest rate change is not', async () => {
  const txs = { [BORROW]: borrowTx, ['e3'.repeat(32)]: spend([], [fn('03')]), ['e8'.repeat(32)]: spend([], [fn('08')]) };
  const other = (code: string) =>
    spend(
      [
        [BORROW, 2],
        [BORROW, 3],
        [`e${code}`.repeat(32), 0],
      ],
      [loan(41000000000n, 10000000n), sidecar(), fn(`0${code}`)],
    );
  const { chain, warnings } = fakeChain(txs);
  assert.deepEqual(await paryonLoanChanges.match(context('c5'.repeat(32), other('8'), txs), chain), []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(await paryonLoanChanges.match(context('c6'.repeat(32), other('3'), txs), chain), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /redeem/);
});

// The real example transactions. Inputs that come from other people's transactions are stood in for.
test('fixtures: loan creation and its full repayment', async () => {
  const { readFileSync } = await import('node:fs');
  const { binToHex, hashTransactionUiOrder } = await import('@bitauth/libauth');
  const { decodeTx } = await import('../src/context.ts');
  const CREATE = 'cb2876e79408f43ae9ce92ccb86319195f521b7ebb4c77635e4bc3a32e3ba091';
  const REPAY = '49c384f515a4ec2165f8e1307426ffc91e01826391dfdb210610fe9c95e9d208';
  const KEY_CATEGORY = 'dc8a5e090628778b6f7b8ad10a773c0c7266c5b93a447e4dca21f3b99da565a9';
  const load = (file: string) =>
    (JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')) as { hex: string }).hex;
  const createHex = load(`${CREATE}_paryon_create_loan.txn`);
  const repayHex = load(`${REPAY}_paryon_repay_loan.txn`);
  assert.equal(binToHex(hashTransactionUiOrder(hexToBin(createHex))), CREATE);
  assert.equal(binToHex(hashTransactionUiOrder(hexToBin(repayHex))), REPAY);

  const txs: Record<string, TransactionBCH> = {
    [CREATE]: decodeTx(createHex),
    // Borrowing contract spent by the creation, price contract and manage function spent by the repayment.
    '236dcdc61be6ea62f048010eda3ac942dc84febcff68bc9153f65f8b34930df1': spend([], [borrowing(922337203685455087n)]),
    '79997273c36b83c2907d5277666e0bdb2bd18d71f8a68bb76a77ae2b7dde3425': spend([], [price()]),
    c453a7a79045beac55e650ddbbe2de6c75a96b8fe39d8c6889405f39e030e0fa: spend([], [...Array.from({ length: 45 }, () => out(1n)), fn('02')]),
  };
  const { chain, warnings } = fakeChain(txs);

  const created = await paryonLoanCreations.match(context(CREATE, txs[CREATE]!, txs), chain);
  assert.equal(created.length, 1);
  const { height, timestamp, wallet_name, tx_fee_bch, ...creation } = created[0]!;
  assert.deepEqual(creation, {
    txid: CREATE,
    loan_vout: 2,
    loan_id: KEY_CATEGORY,
    collateral_bch: '410.00000000',
    token_category: PUSD_CATEGORY,
    token_amount: 10000000n,
    borrowing_fee_bch: '0.56699628',
  });

  const repaid = await paryonLoanChanges.match(context(REPAY, decodeTx(repayHex), txs), chain);
  assert.equal(repaid.length, 1);
  const row = repaid[0]!;
  assert.deepEqual(
    [row.input_index, row.loan_id, row.repaid_token_amount, row.debt_after, row.collateral_before_bch, row.closed],
    [1, KEY_CATEGORY, 10000000n, 0n, '410.00000000', 'true'],
  );
  assert.deepEqual([row.previous_txid, row.previous_event], [CREATE, 'borrow']);
  assert.deepEqual(warnings, []);
});
