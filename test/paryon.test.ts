import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { PUSD_CATEGORIES, STABILITY_POOL_CATEGORIES, loanDebt, loanEvent, stakingReceipt } from '../src/protocols/paryon.ts';
import { paryonLoanChanges, paryonLoanCreations, paryonRedemptions, paryonStaking } from '../src/patterns/index.ts';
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
    block: async () => ({ height: 940000, timestamp: 1690000000 }),
    addressHistory: async () => [],
    unspent: async () => [],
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
    event: 'manage',
    debt_before: 10000000n,
    debt_after: 0n,
    collateral_before_bch: '410.00000000',
    collateral_after_bch: '0.00000000',
    closed: 'true',
    previous_txid: BORROW,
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
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [row.event, row.debt_before, row.debt_after, row.collateral_before_bch, row.collateral_after_bch, row.closed],
    ['manage', 10000000n, 6000000n, '410.00000000', '300.00000000', 'false'],
  );
  assert.deepEqual(warnings, []);
});

test('a change after an earlier change by the owner is linked to it', async () => {
  const PARTIAL = 'c2'.repeat(32);
  const txs = { ...helpers, [BORROW]: borrowTx, [PARTIAL]: partial };
  const { chain, warnings } = fakeChain(txs);
  const close = managed([price(), fn('02'), burn(6000000n), nft(PUSD_CATEGORY, 'mutable', '', 0n), out(30000000000n)], [PARTIAL, 1]);
  const rows = await paryonLoanChanges.match(context('c3'.repeat(32), close, txs), chain);
  // The earlier change has a row of its own (from its own transaction), so only one row here.
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.previous_txid, rows[0]!.debt_before, rows[0]!.closed], [PARTIAL, 6000000n, 'true']);
  assert.deepEqual(warnings, []);
});

test('what others did to the loan since the owner last touched it is listed first, in order', async () => {
  const INTEREST = 'd7'.repeat(32);
  const START = 'd4'.repeat(32);
  const REDEEM = 'd3'.repeat(32);
  // payInterest keeps the loan at index 1, startRedemption at 1, redeem at 0.
  const interest = spend(
    [
      ['e0'.repeat(32), 0],
      [BORROW, 2],
    ],
    [price(), loan(40900000000n, 10000000n), sidecar(), fn('07'), out(100000000n, contract)],
  );
  const start = spend(
    [
      ['e0'.repeat(32), 0],
      [INTEREST, 1],
    ],
    [price(), loan(40900000000n, 10000000n), sidecar(), fn('04')],
  );
  const redeem = spend([[START, 1]], [loan(30900000000n, 6000000n), sidecar(), fn('03'), burn(4000000n)]);
  const txs = { ...helpers, [BORROW]: borrowTx, [INTEREST]: interest, [START]: start, [REDEEM]: redeem };
  const { chain, warnings } = fakeChain(txs);
  const close = managed([price(), fn('02'), burn(6000000n), nft(PUSD_CATEGORY, 'mutable', '', 0n), out(30900000000n)], [REDEEM, 0]);
  const rows = await paryonLoanChanges.match(context('c4'.repeat(32), close, txs), chain);
  assert.deepEqual(
    rows.map((row) => [row.event, row.txid, row.previous_txid, row.debt_before, row.debt_after, row.collateral_before_bch, row.collateral_after_bch, row.closed]),
    [
      ['payInterest', INTEREST, BORROW, 10000000n, 10000000n, '410.00000000', '409.00000000', 'false'],
      ['startRedemption', START, INTEREST, 10000000n, 10000000n, '409.00000000', '409.00000000', 'false'],
      ['redeem', REDEEM, START, 10000000n, 6000000n, '409.00000000', '309.00000000', 'false'],
      ['manage', 'c4'.repeat(32), REDEEM, 6000000n, 0n, '309.00000000', '0.00000000', 'true'],
    ],
  );
  // Rows of other people's transactions carry that transaction's block and no fee.
  assert.deepEqual([rows[0]!.height, rows[0]!.timestamp, rows[0]!.tx_fee_bch], [940000, '2023-07-22T04:26:40.000Z', null]);
  assert.equal(rows[3]!.height, 950000);
  for (const row of rows) assert.deepEqual(Object.keys(row), [...paryonLoanChanges.columns]);
  assert.deepEqual(warnings, []);
});

// What the scan knows about the loan when it is done: its creation and the owner's changes.
const creationRow = { txid: BORROW, loan_vout: 2, loan_id: LOAN_ID, height: 950000, wallet_name: 'w', token_category: PUSD_CATEGORY };
const scanned = (changes: Record<string, unknown>[] = []) =>
  new Map([
    ['paryon-loan-creations', [creationRow]],
    ['paryon-loan-changes', changes],
  ]) as never;
const interestTx = spend(
  [
    ['e0'.repeat(32), 0],
    [BORROW, 2],
  ],
  [price(), loan(40900000000n, 10000000n), sidecar(), fn('07'), out(100000000n, contract)],
);
const INTEREST_TXID = 'd7'.repeat(32);
const summary = (rows: Record<string, unknown>[]) =>
  rows.map((row) => [row.event, row.txid, row.previous_txid, row.debt_before, row.debt_after, row.collateral_before_bch, row.collateral_after_bch, row.closed]);

test('open loan: what others did since the owner last touched it is found from where the loan is now', async () => {
  const REDEEM = 'd3'.repeat(32);
  const redeem = spend([[INTEREST_TXID, 1]], [loan(30900000000n, 6000000n), sidecar(), fn('03'), burn(4000000n)]);
  const txs = { ...helpers, [BORROW]: borrowTx, [INTEREST_TXID]: interestTx, [REDEEM]: redeem };
  const { chain, warnings } = fakeChain(txs);
  // The sidecar, right after the loan, is the unspent output that carries the loan id.
  chain.unspent = async () => [
    { txid: 'ff'.repeat(32), vout: 7, height: 1, tokenCategory: '2e'.repeat(32) },
    { txid: REDEEM, vout: 1, height: 950010, tokenCategory: LOAN_ID },
  ];
  const rows = await paryonLoanChanges.finish!(scanned(), chain);
  assert.deepEqual(summary(rows), [
    ['payInterest', INTEREST_TXID, BORROW, 10000000n, 10000000n, '410.00000000', '409.00000000', 'false'],
    ['redeem', REDEEM, INTEREST_TXID, 10000000n, 6000000n, '409.00000000', '309.00000000', 'false'],
  ]);
  assert.deepEqual([rows[0]!.wallet_name, rows[0]!.loan_id, rows[0]!.token_category, rows[0]!.tx_fee_bch], ['w', LOAN_ID, PUSD_CATEGORY, null]);
  for (const row of rows) assert.deepEqual(Object.keys(row), [...paryonLoanChanges.columns]);

  // After a change by the owner, only what came after that change.
  const PARTIAL = 'c2'.repeat(32);
  const later = spend(
    [
      ['e0'.repeat(32), 0],
      [PARTIAL, 1],
    ],
    [price(), loan(29900000000n, 6000000n), sidecar(), fn('07')],
  );
  const after = fakeChain({ ...helpers, [BORROW]: borrowTx, [PARTIAL]: partial, ['d8'.repeat(32)]: later });
  after.chain.unspent = async () => [{ txid: 'd8'.repeat(32), vout: 2, height: 950020, tokenCategory: LOAN_ID }];
  const managedRow = { ...creationRow, txid: PARTIAL, event: 'manage', closed: 'false' };
  assert.deepEqual(summary(await paryonLoanChanges.finish!(scanned([managedRow]), after.chain)), [
    ['payInterest', 'd8'.repeat(32), PARTIAL, 6000000n, 6000000n, '300.00000000', '299.00000000', 'false'],
  ]);
  assert.deepEqual([...warnings, ...after.warnings], []);
});

test('open loan nobody touched, and a loan the owner closed: nothing to add', async () => {
  const untouched = fakeChain({ [BORROW]: borrowTx });
  untouched.chain.unspent = async () => [{ txid: BORROW, vout: 3, height: 950000, tokenCategory: LOAN_ID }];
  assert.deepEqual(await paryonLoanChanges.finish!(scanned(), untouched.chain), []);
  // A closed loan needs no lookup at all.
  const closed = fakeChain({});
  closed.chain.unspent = async () => assert.fail('no lookup expected');
  const closing = { ...creationRow, txid: 'c1'.repeat(32), event: 'manage', closed: 'true' };
  assert.deepEqual(await paryonLoanChanges.finish!(scanned([closing]), closed.chain), []);
});

test('loan ended by others: its last events and a closing row', async () => {
  const LIQUIDATION = 'd1'.repeat(32);
  // Liquidation: price, loan, sidecar, function; the collateral goes to the stability pool and no loan comes out.
  const liquidation = spend(
    [
      ['e0'.repeat(32), 0],
      [INTEREST_TXID, 1],
      [INTEREST_TXID, 2],
      ['e9'.repeat(32), 0],
    ],
    [price(), fn('01'), out(40900000000n, contract), burn(10000000n)],
  );
  const txs = { ...helpers, ['e9'.repeat(32)]: spend([], [fn('01')]), [BORROW]: borrowTx, [INTEREST_TXID]: interestTx, [LIQUIDATION]: liquidation };
  const { chain, warnings } = fakeChain(txs);
  // The sidecar is gone, so the loan's address history is read, from the owner's last event on.
  const asked: (number | undefined)[] = [];
  chain.addressHistory = async (_address, fromHeight) => (asked.push(fromHeight), [BORROW, INTEREST_TXID, LIQUIDATION]);
  const rows = await paryonLoanChanges.finish!(scanned(), chain);
  assert.deepEqual(summary(rows), [
    ['payInterest', INTEREST_TXID, BORROW, 10000000n, 10000000n, '410.00000000', '409.00000000', 'false'],
    ['liquidate', LIQUIDATION, INTEREST_TXID, 10000000n, 0n, '409.00000000', '0.00000000', 'true'],
  ]);
  assert.deepEqual([rows[1]!.input_index, asked], [1, [950000]]);
  assert.deepEqual(warnings, []);

  // Gone without a trace in the history: said, not guessed.
  const lost = fakeChain({ [BORROW]: borrowTx });
  assert.deepEqual(await paryonLoanChanges.finish!(scanned(), lost.chain), []);
  assert.equal(lost.warnings.length, 1);
});

test('a history that cannot be followed back is warned about', async () => {
  const ODD = 'dd'.repeat(32);
  // The loan sits at output 1 but nothing says how it got there.
  const txs = { ...helpers, [BORROW]: borrowTx, [ODD]: spend([[BORROW, 2]], [price(), loan(41000000000n, 10000000n), sidecar()]) };
  const { chain, warnings } = fakeChain(txs);
  const close = managed([price(), fn('02'), burn(10000000n), nft(PUSD_CATEGORY, 'mutable', '', 0n), out(1n)], [ODD, 1]);
  const rows = await paryonLoanChanges.match(context('c7'.repeat(32), close, txs), chain);
  assert.deepEqual(rows.map((row) => row.event), ['manage']);
  assert.equal(warnings.length, 1);
});

test('loan functions other than manage give no row from their own transaction', async () => {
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
  assert.deepEqual(await paryonLoanChanges.match(context('c6'.repeat(32), other('3'), txs), chain), []);
  assert.deepEqual(warnings, []);
});

// Redemption of someone else's loan by the wallet.
const REDEEMER = '5e'.repeat(32);
const START_TX = 'f4'.repeat(32);
const owners = new Map([['76a914' + '11'.repeat(20) + '88ac', { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const startTx = spend(
  [],
  [
    price(),
    loan(609997000n, 125000n),
    sidecar(),
    fn('04'),
    nft(REDEEMER, 'minting', ''),
    nft(REDEEMER, 'mutable', `${'00'.repeat(32)}48e801000000`, 5000n),
    nft(REDEEMER, 'none', `${'11'.repeat(20)}f26c0000`),
    pusd(125000n, contract),
  ],
);
const finish = (from: [string, number], outputs: Output[]) =>
  spend(
    [
      [from[0], 1],
      [from[0], 2],
      ['e3'.repeat(32), 0],
      from,
      [START_TX, 6],
      [START_TX, 7],
    ],
    outputs,
  );
const redeemFn = { ['e3'.repeat(32)]: spend([], [fn('03')]) };

test('redemption finished: PUSD burned, BCH paid out, linked to its start', async () => {
  const txs = { ...redeemFn, [START_TX]: startTx };
  const { chain, warnings } = fakeChain(txs);
  const tx = finish([START_TX, 5], [loan(161807685n, 0n), sidecar(), fn('03'), burn(125000n), out(448189315n), out(5402n)]);
  const ctx = buildContext('f3'.repeat(32), tx, block, new Map(Object.entries(txs)), owners);
  const rows = await paryonRedemptions.match(ctx, chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...paryonRedemptions.columns]);
  const { height, timestamp, tx_fee_bch, ...rest } = rows[0]!;
  assert.deepEqual(rest, {
    txid: 'f3'.repeat(32),
    wallet_name: 'w',
    event: 'finish',
    loan_id: LOAN_ID,
    token_category: PUSD_CATEGORY,
    token_amount: 125000n,
    redeemed_token_amount: 125000n,
    returned_token_amount: 0n,
    bch: '4.48189315',
    start_txid: START_TX,
    swaps: 0,
  });
  assert.deepEqual(warnings, []);
  // The redeemer does not own the loan: no loan rows.
  assert.deepEqual(await paryonLoanChanges.match(ctx, chain), []);
});

test('redemption started: the PUSD locked, if the payout address is the wallet\'s', async () => {
  const parents = {
    ['e0'.repeat(32)]: spend([], [price()]),
    ['e5'.repeat(32)]: spend([], [out(1n), loan(609997000n, 125000n), sidecar()]),
    ['e4'.repeat(32)]: spend([], [fn('04')]),
    ['e6'.repeat(32)]: spend([], [pusd(564590n)]),
  };
  const started: TransactionBCH = {
    ...startTx,
    inputs: spend(
      [
        ['e0'.repeat(32), 0],
        ['e5'.repeat(32), 1],
        ['e5'.repeat(32), 2],
        ['e4'.repeat(32), 0],
        ['e6'.repeat(32), 0],
      ],
      [],
    ).inputs,
  };
  const { chain, warnings } = fakeChain({});
  const rows = await paryonRedemptions.match(buildContext(START_TX, started, block, new Map(Object.entries(parents)), owners), chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...paryonRedemptions.columns]);
  assert.deepEqual(
    [rows[0]!.event, rows[0]!.loan_id, rows[0]!.token_amount, rows[0]!.bch, rows[0]!.start_txid],
    ['start', LOAN_ID, 125000n, null, START_TX],
  );
  // The same transaction with a payout address of someone else is not the wallet's redemption.
  const foreign = { ...started, outputs: started.outputs.map((o, i) => (i === 6 ? nft(REDEEMER, 'none', `${'22'.repeat(20)}f26c0000`) : o)) };
  const noWalletInputs = new Map(Object.entries({ ...parents, ['e6'.repeat(32)]: spend([], [pusd(564590n, contract)]) }));
  assert.deepEqual(await paryonRedemptions.match(buildContext(START_TX, foreign, block, noWalletInputs, owners), chain), []);
  assert.deepEqual(warnings, []);
});

test('redemption: partly redeemed after a swap to another loan, the rest comes back', async () => {
  const SWAP = 'f6'.repeat(32);
  // A swap spends the redemption at input 3 and recreates it at output 3.
  const swap = spend(
    [
      ['00'.repeat(32), 0],
      ['00'.repeat(32), 1],
      ['00'.repeat(32), 2],
      [START_TX, 5],
    ],
    [loan(1n, 1n), sidecar(), fn('06'), nft(REDEEMER, 'mutable', `${'00'.repeat(32)}48e801000000`, 5000n)],
  );
  const txs = { ...redeemFn, [START_TX]: startTx, [SWAP]: swap };
  const { chain, warnings } = fakeChain(txs);
  const tx = finish([SWAP, 3], [loan(1n, 0n), sidecar(), fn('03'), burn(100000n), out(358551452n), pusd(25000n)]);
  // Input 0 and 1 must resolve to the loan and its sidecar.
  const parents = new Map(Object.entries({ ...txs, [SWAP]: { ...swap, outputs: [swap.outputs[0]!, loan(9n, 100000n), sidecar(), swap.outputs[3]!] } }));
  const rows = await paryonRedemptions.match(buildContext('f7'.repeat(32), tx, block, parents, owners), chain);
  assert.deepEqual(
    [rows[0]!.token_amount, rows[0]!.redeemed_token_amount, rows[0]!.returned_token_amount, rows[0]!.start_txid, rows[0]!.swaps],
    [125000n, 100000n, 25000n, START_TX, 1],
  );
  assert.deepEqual(warnings, []);
});

test("someone else's redemption is not the wallet's", async () => {
  const txs = { ...redeemFn, [START_TX]: startTx };
  const { chain, warnings } = fakeChain(txs);
  const tx = finish([START_TX, 5], [loan(161807685n, 0n), sidecar(), fn('03'), burn(125000n), out(448189315n, contract)]);
  assert.deepEqual(await paryonRedemptions.match(buildContext('f8'.repeat(32), tx, block, new Map(Object.entries(txs)), owners), chain), []);
  assert.deepEqual(warnings, []);
});

// Staking in the stability pool.
const POOL = STABILITY_POOL_CATEGORIES[1]!;
const pool = (sats: bigint) => nft(POOL, 'minting', '0e000000177beb000000177beb00', sats);
const poolFn = (code: string) => nft(POOL, 'none', code);
const receipt = (commitment: string) => ({ ...nft(POOL, 'none', commitment), lockingBytecode: wallet });
const staking = (tx: TransactionBCH, parents: Record<string, TransactionBCH>) =>
  paryonStaking.match(buildContext('5a'.repeat(32), tx, block, new Map(Object.entries(parents)), owners), fakeChain({}).chain);
const P = '50'.repeat(32);

test('staking receipt: epoch and amount, also with a sign byte or no amount', () => {
  assert.deepEqual(stakingReceipt(receipt('01000000404b4c')), { epoch: 1, amount: 5000000n });
  assert.deepEqual(stakingReceipt(receipt('0e000000ffff00')), { epoch: 14, amount: 65535n });
  assert.deepEqual(stakingReceipt(receipt('02000000')), { epoch: 2, amount: 0n });
  assert.equal(stakingReceipt(poolFn('04')), undefined);
  assert.equal(stakingReceipt(nft(LOAN_ID, 'none', '01000000404b4c')), undefined);
});

test('stake: PUSD paid into the pool for a receipt', async () => {
  const parents = { [P]: spend([], [pool(5700n), pusd(10000n, contract), poolFn('01')]) };
  const tx = spend(
    [
      [P, 0],
      [P, 1],
      [P, 2],
    ],
    [pool(5700n), pusd(5010000n, contract), poolFn('01'), receipt('01000000404b4c'), pusd(5000000n), out(1n)],
  );
  const rows = await staking(tx, parents);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...paryonStaking.columns]);
  const { txid, height, timestamp, tx_fee_bch, ...rest } = rows[0]!;
  assert.deepEqual(rest, {
    wallet_name: 'w',
    event: 'stake',
    token_category: PUSD_CATEGORY,
    staked_before: 0n,
    staked_after: 5000000n,
    returned_token_amount: 0n,
    bch: '0.00000000',
    epoch: 1,
    previous_txid: null,
  });
});

test('claim: earnings are what the payout contract loses, not the size of the output', async () => {
  const STAKE = '51'.repeat(32);
  const payout = (sats: bigint) => nft(POOL, 'minting', '0100000065b59800000065b598000000e53e1004', sats);
  const parents = { [P]: spend([], [payout(58698228n)]), [STAKE]: spend([], [receipt('01000000404b4c'), out(7499999000n)]) };
  const tx = spend(
    [
      [P, 0],
      [STAKE, 0],
      [STAKE, 1],
    ],
    [payout(24638396n), receipt('020000003c4e3f'), out(7534057832n)],
  );
  const rows = await staking(tx, parents);
  assert.deepEqual(
    [rows[0]!.event, rows[0]!.staked_before, rows[0]!.staked_after, rows[0]!.bch, rows[0]!.epoch, rows[0]!.previous_txid],
    ['claim', 5000000n, 4148796n, '0.34059832', 1, STAKE],
  );
});

test('unstake: PUSD back plus the earnings of the running epoch', async () => {
  const CLAIM = '52'.repeat(32);
  const parents = {
    [P]: spend([], [pool(18938361n), pusd(15452471n, contract), poolFn('04')]),
    [CLAIM]: spend([], [out(1n), receipt('0e0000003c4e3f')]),
  };
  const tx = spend(
    [
      [P, 0],
      [P, 1],
      [P, 2],
      [CLAIM, 1],
    ],
    [pool(13847327n), pusd(11303675n, contract), poolFn('04'), pusd(4148796n), out(5091034n)],
  );
  const rows = await staking(tx, parents);
  assert.deepEqual(
    [rows[0]!.event, rows[0]!.staked_before, rows[0]!.staked_after, rows[0]!.returned_token_amount, rows[0]!.bch, rows[0]!.previous_txid],
    ['unstake', 4148796n, 0n, 4148796n, '0.05091034', CLAIM],
  );
});

test("someone else's stake in a transaction the wallet only pays for gives no row", async () => {
  const parents = { [P]: spend([], [pool(5700n), pusd(10000n, contract), poolFn('01')]) };
  const tx = spend(
    [
      [P, 0],
      [P, 1],
      [P, 2],
    ],
    [pool(5700n), pusd(5010000n, contract), poolFn('01'), nft(POOL, 'none', '01000000404b4c')],
  );
  assert.deepEqual(await staking(tx, parents), []);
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
    [row.event, row.input_index, row.loan_id, row.debt_before, row.debt_after, row.collateral_before_bch, row.closed],
    ['manage', 1, KEY_CATEGORY, 10000000n, 0n, '410.00000000', 'true'],
  );
  assert.equal(row.previous_txid, CREATE);
  assert.deepEqual(warnings, []);
});
