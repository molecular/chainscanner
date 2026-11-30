import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { MORIA_VERSIONS, contractFunction, loanEnding, moriaLoan, nftHash, p2nfthHash } from '../src/protocols/moria.ts';
import { moriaLoans, moriaRedemptions } from '../src/patterns/index.ts';
import type { ChainAccess, Owner, Row } from '../src/types.ts';

// Made-up transactions in the layout the Moria contracts enforce.
const V0 = MORIA_VERSIONS[0]!.category;
const V1 = MORIA_VERSIONS[1]!.category;
const KEY_CATEGORY = '5e'.repeat(32);
const ORACLE_CATEGORY = '0c'.repeat(32);
const block = { height: 900000, timestamp: 1748000000 };
const contract = hexToBin(`aa20${'cc'.repeat(32)}87`);
const loanContract = hexToBin(`aa20${'dd'.repeat(32)}87`);
const wallet = hexToBin(`76a914${'11'.repeat(20)}88ac`);
const stranger = hexToBin(`76a914${'22'.repeat(20)}88ac`);
const owners = new Map<string, Owner>([[binToHex(wallet), { wallet: 'w', chain: 0, index: 0, address: 'bitcoincash:made-up' }]]);

/** Little-endian hex of `value` in `bytes` bytes. */
const le = (value: bigint, bytes: number) => value.toString(16).padStart(bytes * 2, '0').match(/../g)!.reverse().join('');
type Capability = 'none' | 'mutable' | 'minting';
const out = (sats: bigint, lockingBytecode = wallet): Output => ({ lockingBytecode, valueSatoshis: sats });
const nft = (category: string, capability: Capability, commitment: string, sats = 1000n, amount = 0n, lockingBytecode = contract): Output => ({
  lockingBytecode,
  valueSatoshis: sats,
  token: { category: hexToBin(category), amount, nft: { capability, commitment: hexToBin(commitment) } },
});
const musd = (category: string, amount: bigint, lockingBytecode = wallet): Output => ({
  lockingBytecode,
  valueSatoshis: 1000n,
  token: { category: hexToBin(category), amount },
});
const minter = (category: string, supply: bigint) => nft(category, 'minting', '010203', 1000n, supply);
const key = (lockingBytecode = wallet) => nft(KEY_CATEGORY, 'none', '07', 675n, 0n, lockingBytecode);
const KEY_HASH = nftHash(key())!;
/** v1 oracle: time (6 bytes), usage fee (2), sequence number (4), price in cents (4). */
const oracleV1 = (price: bigint, time = 1748000000n) => nft(ORACLE_CATEGORY, 'mutable', le(time, 6) + 'e803' + '01000000' + le(price, 4), 200000n);
/** v0 oracle: oracle id (20 bytes), time (4), two sequence numbers (4 + 4), price in cents (4). */
const oracleV0 = (price: bigint) => nft(ORACLE_CATEGORY, 'mutable', 'aa'.repeat(20) + le(1733000000n, 4) + '01000000' + '01000000' + le(price, 4), 10800n);
/** v1 loan: key NFT hash (32 bytes), principal in whole MUSD (2), interest in basis points (2), since (4). */
const loanV1 = (sats: bigint, principal: bigint, bp: bigint, since = 1747000000n, keyHash = KEY_HASH) =>
  nft(V1, 'none', keyHash + le(principal, 2) + le(bp, 2) + le(since, 4), sats, 0n, loanContract);
/** v0 loan: borrower public key hash (20 bytes), principal in base units. */
const loanV0 = (sats: bigint, principalLe: string, pkh = '11'.repeat(20)) => nft(V0, 'none', pkh + principalLe, sats, 0n, loanContract);

/** An input script that calls contract function `selector`: the number, then the contract code. */
const call = (selector: number) => hexToBin(`${selector === 0 ? '00' : (0x50 + selector).toString(16)}02aabb`);
const P2NFTH_REDEEM = `20${KEY_HASH}78ce7bcf7eaa87`;
const p2nfth = (sats: bigint) => out(sats, hexToBin(`aa20${'ee'.repeat(32)}87`));

/** A transaction spending output `vout` of `txid` at each input, in order; `unlock` by input index. */
function spend(parents: [string, number][], outputs: Output[], unlock: Record<number, Uint8Array> = {}): TransactionBCH {
  return {
    version: 2,
    locktime: 0,
    inputs: parents.map(([txid, vout], index) => ({
      outpointTransactionHash: hexToBin(txid),
      outpointIndex: vout,
      sequenceNumber: 0,
      unlockingBytecode: unlock[index] ?? new Uint8Array(),
    })),
    outputs,
  };
}

function fakeChain(txs: Record<string, TransactionBCH>, extra: Partial<ChainAccess> = {}) {
  const warnings: string[] = [];
  const chain: ChainAccess = {
    async transaction(txid) {
      const tx = txs[txid];
      if (!tx) throw new Error(`unexpected fetch of ${txid}`);
      return tx;
    },
    block: async () => ({ height: 900100, timestamp: 1748100000 }),
    addressHistory: async () => [],
    unspent: async () => [],
    prefetch: async () => {},
    memo: async (_key, compute) => compute(),
    warn: (message) => void warnings.push(message),
    ...extra,
  };
  return { chain, warnings };
}

const context = (txid: string, txs: Record<string, TransactionBCH>) => buildContext(txid, txs[txid]!, block, new Map(Object.entries(txs)), owners);

const FUND = 'f0'.repeat(32);
const BORROW = 'b0'.repeat(32);
const REPAY = 'e0'.repeat(32);
const REDEEM = 'd0'.repeat(32);
const CLAIM = 'c0'.repeat(32);

/** Outputs to spend: minter, oracle, BCH of the wallet, key minter, MUSD of the wallet, an interest-rate oracle. */
const fundTx = spend([], [minter(V1, 5000000n), oracleV1(40000n), out(1000000000n), nft(KEY_CATEGORY, 'minting', '07', 100000n), musd(V1, 250000n), nft('0b'.repeat(32), 'mutable', '00', 100000n)]);
/** Borrow 1000 MUSD at 1 % against 5 BCH. */
const borrowTx = spend(
  [[FUND, 0], [FUND, 1], [FUND, 2], [FUND, 3]],
  [minter(V1, 4900000n), oracleV1(40000n), loanV1(500000000n, 1000n, 100n), musd(V1, 100000n), out(499990000n), nft(KEY_CATEGORY, 'minting', '08', 101000n), key()],
);

test('loan states of both versions are read from the NFT commitment', () => {
  const v0 = moriaLoan(loanV0(382472190n, 'a08601'))!;
  assert.equal(v0.version.name, 'v0');
  assert.equal(v0.principal, 100000n);
  assert.equal(v0.borrower, '11'.repeat(20));
  assert.equal(v0.interestBp, null);

  const v1 = moriaLoan(loanV1(500000000n, 1000n, 202n))!;
  assert.equal(v1.version.name, 'v1');
  assert.equal(v1.principal, 100000n);
  assert.equal(v1.borrower, KEY_HASH);
  assert.equal(v1.interestBp, 202n);
  assert.equal(v1.since, 1747000000n);

  // MUSD itself and the minter are not loans.
  assert.equal(moriaLoan(musd(V1, 5n)), undefined);
  assert.equal(moriaLoan(minter(V1, 5n)), undefined);
});

test('the contract function and a pay-to-NFT-hash unlock are read from the input script', () => {
  assert.equal(contractFunction(call(0)), 0);
  assert.equal(contractFunction(call(3)), 3);
  assert.equal(contractFunction(new Uint8Array()), undefined);
  assert.equal(p2nfthHash(hexToBin(`00${(P2NFTH_REDEEM.length / 2).toString(16)}${P2NFTH_REDEEM}`)), KEY_HASH);
  assert.equal(p2nfthHash(call(1)), undefined);
});

test('a v0 repayment is the borrower\'s while the collateral covers 110 % of the debt, a liquidation below', () => {
  // 100 MUSD against 0.266 BCH at 409.35 USD: 108.9 %.
  const weak = loanV0(26600462n, '1027');
  assert.equal(loanEnding(weak, call(1), oracleV0(40935n).token!.nft!.commitment, undefined), 'liquidate');
  // The same debt against 0.3 BCH: 122.8 %.
  const sound = loanV0(30000000n, '1027');
  assert.equal(loanEnding(sound, call(1), oracleV0(40935n).token!.nft!.commitment, undefined), 'repay');
  assert.equal(loanEnding(sound, call(2), oracleV0(40935n).token!.nft!.commitment, undefined), 'sunset_redeem');
});

test('borrowing gives a row with the new loan', async () => {
  const txs = { [FUND]: fundTx, [BORROW]: borrowTx };
  const { chain, warnings } = fakeChain(txs);
  const rows = await moriaLoans.match(context(BORROW, txs), chain);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.event, 'borrow');
  assert.equal(row.version, 'v1');
  assert.equal(row.loan_id, BORROW);
  assert.equal(row.principal_after, 100000n);
  assert.equal(row.collateral_after_bch, '5.00000000');
  assert.equal(row.interest_bp, 100n);
  assert.equal(row.token_delta, 100000n);
  assert.equal(row.loan_vout, 2);
  assert.deepEqual(await moriaRedemptions.match(context(BORROW, txs), chain), []);
  assert.deepEqual(warnings, []);
});

test('repaying with the key NFT closes the loan and reports the interest', async () => {
  const repayTx = spend(
    [[BORROW, 0], [BORROW, 1], [BORROW, 2], [BORROW, 6], [BORROW, 3], [FUND, 4]],
    [minter(V1, 5000000n), oracleV1(40000n), musd(V1, 33n, contract), key(), out(499990000n), musd(V1, 249967n)],
    { 2: call(2) },
  );
  const txs = { [FUND]: fundTx, [BORROW]: borrowTx, [REPAY]: repayTx };
  const { chain } = fakeChain(txs);
  const rows = await moriaLoans.match(context(REPAY, txs), chain);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.event, 'repay');
  assert.equal(row.loan_id, BORROW);
  assert.equal(row.principal_before, 100000n);
  assert.equal(row.principal_after, 0n);
  assert.equal(row.collateral_before_bch, '5.00000000');
  assert.equal(row.interest_token_amount, 33n);
  assert.equal(row.closed, 'true');
  assert.equal(row.token_delta, -100033n);
  assert.deepEqual(await moriaRedemptions.match(context(REPAY, txs), chain), []);
});

test('adding collateral keeps the loan and raises its BCH', async () => {
  const OPEN = 'a1'.repeat(32);
  const ADD = 'a2'.repeat(32);
  const openTx = spend([[FUND, 0], [FUND, 1], [FUND, 2]], [minter(V0, 1n), oracleV0(40000n), loanV0(300000000n, 'a08601'), musd(V0, 100000n), out(600000000n)]);
  const addTx = spend([[OPEN, 2], [OPEN, 4]], [loanV0(400000000n, 'a08601'), out(499990000n)], { 0: call(0) });
  const txs = { [FUND]: fundTx, [OPEN]: openTx, [ADD]: addTx };
  const { chain } = fakeChain(txs);
  const rows = await moriaLoans.match(context(ADD, txs), chain);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.event, 'add_collateral');
  assert.equal(row.version, 'v0');
  assert.equal(row.loan_id, OPEN);
  assert.equal(row.collateral_before_bch, '3.00000000');
  assert.equal(row.collateral_after_bch, '4.00000000');
  assert.equal(row.principal_after, 100000n);
  assert.equal(row.loan_vout, 0);
});

/** Someone redeems the loan of BORROW: 1000 MUSD and 33 interest for 2.5 BCH at 400 USD; 2.4999 BCH stay for the borrower. */
const redeemTx = (redeemer: Uint8Array) =>
  spend(
    [[BORROW, 0], [BORROW, 1], [BORROW, 2], [FUND, 5], [FUND, 4]],
    [minter(V1, 5000000n), oracleV1(40000n), musd(V1, 33n, contract), nft('0b'.repeat(32), 'mutable', '00', 101000n), p2nfth(249990000n), { ...musd(V1, 149967n, redeemer), valueSatoshis: 250000000n }],
    { 2: call(3) },
  );

test('redeeming MUSD against someone else\'s loan is a redemption of the wallet, not a loan event', async () => {
  // The loan belongs to another key; the wallet pays the MUSD and gets the BCH.
  const otherBorrow = spend([[FUND, 0], [FUND, 1], [FUND, 2], [FUND, 3]], [...borrowTx.outputs.slice(0, 2), loanV1(500000000n, 1000n, 100n, 1747000000n, '99'.repeat(32)), ...borrowTx.outputs.slice(3)]);
  const txs = { [FUND]: fundTx, [BORROW]: otherBorrow, [REDEEM]: redeemTx(wallet) };
  const { chain, warnings } = fakeChain(txs);
  assert.deepEqual(await moriaLoans.match(context(REDEEM, txs), chain), []);
  const rows = await moriaRedemptions.match(context(REDEEM, txs), chain);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.event, 'redeem');
  assert.equal(row.loan_id, BORROW);
  assert.equal(row.principal, 100000n);
  assert.equal(row.interest_token_amount, 33n);
  assert.equal(row.collateral_bch, '5.00000000');
  assert.equal(row.remainder_bch, '2.49990000');
  assert.equal(row.token_delta, -100033n);
  assert.deepEqual(warnings, []);
});

test('a loan that others redeemed gets its closing row at the end, and the claim of the rest links to it', async () => {
  const claimTx = spend([[BORROW, 6], [REDEEM, 4]], [key(), out(249989000n)], { 1: hexToBin(`00${(P2NFTH_REDEEM.length / 2).toString(16)}${P2NFTH_REDEEM}`) });
  const txs = { [FUND]: fundTx, [BORROW]: borrowTx, [REDEEM]: redeemTx(stranger), [CLAIM]: claimTx };
  const { chain, warnings } = fakeChain(txs, { addressHistory: async () => [BORROW, REDEEM] });

  const borrowRows = await moriaLoans.match(context(BORROW, txs), chain);
  const closing = await moriaLoans.finish!(new Map<string, readonly Row[]>([['moria-loans', borrowRows]]), chain);
  assert.equal(closing.length, 1);
  const row = closing[0]!;
  assert.equal(row.txid, REDEEM);
  assert.equal(row.event, 'redeem');
  assert.equal(row.loan_id, BORROW);
  assert.equal(row.height, 900100);
  assert.equal(row.principal_before, 100000n);
  assert.equal(row.collateral_before_bch, '5.00000000');
  assert.equal(row.remainder_bch, '2.49990000');
  assert.equal(row.interest_token_amount, 33n);
  assert.equal(row.closed, 'true');
  assert.equal(row.bch_delta, null);

  const claims = await moriaLoans.match(context(CLAIM, txs), chain);
  assert.equal(claims.length, 1);
  assert.equal(claims[0]!.event, 'claim');
  assert.equal(claims[0]!.loan_id, BORROW);
  assert.equal(claims[0]!.remainder_bch, '2.49990000');
  assert.equal(claims[0]!.previous_txid, REDEEM);
  assert.deepEqual(warnings, []);
});

test('a loan that is still unspent, or that its owner closed, gets no closing row', async () => {
  const txs = { [FUND]: fundTx, [BORROW]: borrowTx };
  const open = fakeChain(txs, { unspent: async () => [{ txid: BORROW, vout: 2, height: 900000 }] });
  const borrowRows = await moriaLoans.match(context(BORROW, txs), open.chain);
  assert.deepEqual(await moriaLoans.finish!(new Map([['moria-loans', borrowRows]]), open.chain), []);

  const closed = fakeChain(txs, {
    addressHistory: async () => {
      throw new Error('a closed loan must not be followed');
    },
  });
  const repaid: Row = { ...borrowRows[0]!, event: 'repay', closed: 'true', loan_vout: null };
  assert.deepEqual(await moriaLoans.finish!(new Map([['moria-loans', [...borrowRows, repaid]]]), closed.chain), []);
});
