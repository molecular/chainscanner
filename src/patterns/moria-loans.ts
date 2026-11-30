import { binToHex } from '@bitauth/libauth';
import type { Output } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import { loanEnding, minterVersion, moriaLoan, nftHash, p2nfthHash } from '../protocols/moria.ts';
import type { MoriaVersion } from '../protocols/moria.ts';
import type { ChainAccess, Pattern, Row, TxContext } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** No loan is changed anywhere near this often. */
const MAX_CHANGES = 10000;

/** Events after which a loan is still open, at the output index in `loan_vout`. */
const OPEN_EVENTS = ['borrow', 'add_collateral', 'refinance'];
const CLOSING_EVENTS = ['repay', 'liquidate', 'redeem', 'sunset_redeem'];

/**
 * The transaction that created the loan at `txid:vout` (its borrow), used as the loan's
 * id. A loan that is changed is spent and created anew at the same index.
 */
export async function loanOrigin(txid: string, vout: number, chain: ChainAccess): Promise<string> {
  for (let count = 0; count < MAX_CHANGES; count++) {
    const input = (await chain.transaction(txid)).inputs[vout];
    if (!input) break;
    const previousTxid = binToHex(input.outpointTransactionHash);
    if (!moriaLoan((await chain.transaction(previousTxid)).outputs[input.outpointIndex])) break;
    [txid, vout] = [previousTxid, input.outpointIndex];
  }
  return txid;
}

/** MUSD paid as interest at `output`, or null where the version has no interest. */
export function interestPaid(version: MoriaVersion, output: Pick<Output, 'token'> | undefined): bigint | null {
  if (version.name === 'v0') return null;
  const token = output?.token;
  return token && !token.nft && binToHex(token.category) === version.category ? token.amount : 0n;
}

/** The columns every row of a wallet's own transaction shares. */
const own = (ctx: TxContext, version: MoriaVersion): Row => ({
  txid: ctx.txid,
  height: ctx.height,
  timestamp: isoTime(ctx.timestamp),
  wallet_name: ctx.wallets.join('+'),
  version: version.name,
  token_category: version.category,
  bch_delta: bch(ctx.walletDelta.satoshis),
  token_delta: ctx.walletDelta.tokens.get(version.category) ?? 0n,
  tx_fee_bch: bch(ctx.fee),
});

/** Where a loan ended without its owner; stored in the cache, so plain JSON. */
interface LoanEnd {
  txid: string;
  /** Index of the loan among the inputs of that transaction. */
  input: number;
}

/**
 * The transaction that ended the loan last seen at `txid:vout`, i.e. spent it without
 * creating it anew. There is no way to ask a server who spent an output, and all loans
 * of a version share one address, so this reads that address's history from
 * `fromHeight` on.
 */
async function findEnd(txid: string, vout: number, fromHeight: number, chain: ChainAccess): Promise<LoanEnd | undefined> {
  const address = cashAddress((await chain.transaction(txid)).outputs[vout]!.lockingBytecode);
  const history = await chain.addressHistory(address, fromHeight);
  await chain.prefetch(history);
  const spenders = new Map<string, LoanEnd>();
  for (const candidate of history) {
    const tx = await chain.transaction(candidate);
    tx.inputs.forEach((input, index) => spenders.set(`${binToHex(input.outpointTransactionHash)}:${input.outpointIndex}`, { txid: candidate, input: index }));
  }
  for (let count = 0; count < MAX_CHANGES; count++) {
    const next = spenders.get(`${txid}:${vout}`);
    if (!next) return undefined;
    if (!moriaLoan((await chain.transaction(next.txid)).outputs[next.input])) return next;
    [txid, vout] = [next.txid, next.input];
  }
  return undefined;
}

/**
 * Loans a scanned wallet took out on Moria (MUSD), from borrowing to the end, one row
 * per event. `loan_id` is the transaction that created the loan. `principal_` is the
 * debt without interest in MUSD base units (1 MUSD = 100).
 *
 * Events of the wallet itself:
 *  - `borrow`: collateral goes into a new loan, the wallet gets `principal_after` MUSD.
 *  - `add_collateral`: more BCH goes into the loan.
 *  - `refinance` (v1): principal, collateral or interest rate change; interest so far is paid.
 *  - `repay`: the wallet pays the principal (and interest) and gets the collateral back.
 *  - `claim` (v1): the wallet collects `remainder_bch`, what a redemption left of its
 *    collateral, by showing the loan's key NFT.
 *  - `update`: the wallet had the minter take over the oracle's latest price. No loan
 *    is involved; the wallet pays the oracle's and the miners' fee.
 *
 * What others did to a loan, found by following it after its owner last touched it:
 *  - `redeem` (v1) / `sunset_redeem` (v0): someone paid the debt in MUSD and took
 *    collateral worth that much at the oracle's price. `remainder_bch` is the rest: in
 *    v0 it is paid to the borrower's address in the same transaction, in v1 it waits
 *    for a `claim`.
 *  - `liquidate`: the collateral no longer covered the debt with the required margin;
 *    someone paid the debt and took all of the collateral.
 *
 * `interest_token_amount` is the MUSD interest charged in that transaction (v1). The
 * borrower pays it on top of the principal; in a redemption or liquidation the one
 * who ends the loan pays it and is compensated from the collateral. `bch_delta`,
 * `token_delta` (MUSD) and `tx_fee_bch` are the wallets' balance changes in the whole
 * transaction; they are empty on rows for what others did and repeat when a
 * transaction has several rows.
 */
export const moriaLoans: Pattern = {
  name: 'moria-loans',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'version',
    'event',
    'loan_id',
    'token_category',
    'principal_before',
    'principal_after',
    'collateral_before_bch',
    'collateral_after_bch',
    'interest_bp',
    'interest_token_amount',
    'remainder_bch',
    'closed',
    'loan_vout',
    'previous_txid',
    'bch_delta',
    'token_delta',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    const rows: Row[] = [];
    const funded = ctx.inputs.some((input) => input.prevout?.owner);
    const version = minterVersion(ctx.inputs[0]?.prevout);
    const spent = ctx.inputs[2];
    const before = version ? moriaLoan(spent?.prevout) : undefined;
    const after = version ? moriaLoan(ctx.outputs[2]) : undefined;

    if (version && !before && after) {
      // The borrowed MUSD are at output 3; it is the wallet's loan if they go to the wallet.
      if (!ctx.outputs[3]?.owner) return [];
      rows.push({
        ...own(ctx, version),
        event: 'borrow',
        loan_id: ctx.txid,
        principal_before: 0n,
        principal_after: after.principal,
        collateral_before_bch: bch(0n),
        collateral_after_bch: bch(ctx.outputs[2]!.valueSatoshis),
        interest_bp: after.interestBp,
        interest_token_amount: null,
        remainder_bch: null,
        closed: 'false',
        loan_vout: 2,
        previous_txid: null,
      });
    } else if (version && before && after && funded) {
      // Only the holder of the key NFT can refinance. Interest so far is paid at output 4.
      rows.push({
        ...own(ctx, version),
        event: 'refinance',
        loan_id: await loanOrigin(spent!.outpointTxid, spent!.outpointIndex, chain),
        principal_before: before.principal,
        principal_after: after.principal,
        collateral_before_bch: bch(spent!.prevout!.valueSatoshis),
        collateral_after_bch: bch(ctx.outputs[2]!.valueSatoshis),
        interest_bp: after.interestBp,
        interest_token_amount: interestPaid(version, ctx.outputs[4]),
        remainder_bch: null,
        closed: 'false',
        loan_vout: 2,
        previous_txid: spent!.outpointTxid,
      });
    } else if (version && before && !after) {
      const ending = loanEnding(spent!.prevout!, ctx.tx.inputs[2]!.unlockingBytecode, ctx.inputs[1]?.prevout?.token?.nft?.commitment, ctx.inputs[3]?.prevout);
      if (ending === undefined) chain.warn(`${ctx.txid} ends a Moria loan in a way this tool does not know; left out`);
      // v0 pays what a redemption leaves of the collateral to the borrower's address at output 2.
      const redeemedByOthers = ending === 'sunset_redeem' && !funded && ctx.outputs[2]?.owner !== undefined;
      // Anything else is the wallet ending a loan as anyone could: moria-redemptions.
      if ((ending === 'repay' && funded) || redeemedByOthers) {
        rows.push({
          ...own(ctx, version),
          event: ending,
          loan_id: await loanOrigin(spent!.outpointTxid, spent!.outpointIndex, chain),
          principal_before: before.principal,
          principal_after: 0n,
          collateral_before_bch: bch(spent!.prevout!.valueSatoshis),
          collateral_after_bch: bch(0n),
          interest_bp: before.interestBp,
          interest_token_amount: interestPaid(version, ctx.outputs[2]),
          remainder_bch: redeemedByOthers ? bch(ctx.outputs[2]!.valueSatoshis) : null,
          closed: 'true',
          loan_vout: null,
          previous_txid: spent!.outpointTxid,
          ...(redeemedByOthers ? { tx_fee_bch: null } : {}),
        });
      }
    } else if (version && funded && !before && !after) {
      rows.push({
        ...own(ctx, version),
        event: 'update',
        loan_id: null,
        principal_before: null,
        principal_after: null,
        collateral_before_bch: null,
        collateral_after_bch: null,
        interest_bp: null,
        interest_token_amount: null,
        remainder_bch: null,
        closed: null,
        loan_vout: null,
        previous_txid: null,
      });
    }

    // Without the minter, the borrower can only add collateral: the loan stays as it is, with more BCH.
    if (!version && funded) {
      for (const input of ctx.inputs) {
        const loan = moriaLoan(input.prevout);
        const kept = ctx.outputs[input.index];
        if (!loan || moriaLoan(kept)?.commitment !== loan.commitment) continue;
        rows.push({
          ...own(ctx, loan.version),
          event: 'add_collateral',
          loan_id: await loanOrigin(input.outpointTxid, input.outpointIndex, chain),
          principal_before: loan.principal,
          principal_after: loan.principal,
          collateral_before_bch: bch(input.prevout!.valueSatoshis),
          collateral_after_bch: bch(kept!.valueSatoshis),
          interest_bp: loan.interestBp,
          interest_token_amount: null,
          remainder_bch: null,
          closed: 'false',
          loan_vout: input.index,
          previous_txid: input.outpointTxid,
        });
      }
    }

    // What a redemption left of the collateral sits on an output that the loan's key NFT unlocks.
    const keys = new Set(ctx.inputs.filter((input) => input.prevout?.owner).map((input) => nftHash(input.prevout)));
    for (const input of ctx.inputs) {
      if (!input.prevout || input.prevout.token) continue;
      const hash = p2nfthHash(ctx.tx.inputs[input.index]!.unlockingBytecode);
      if (hash === undefined || !keys.has(hash)) continue;
      // The redemption has the loan at input 2.
      const redeemed = (await chain.transaction(input.outpointTxid)).inputs[2];
      const loanTxid = redeemed ? binToHex(redeemed.outpointTransactionHash) : undefined;
      const loan = redeemed ? moriaLoan((await chain.transaction(loanTxid!)).outputs[redeemed.outpointIndex]) : undefined;
      if (loan?.borrower !== hash) continue;
      rows.push({
        ...own(ctx, loan.version),
        event: 'claim',
        loan_id: await loanOrigin(loanTxid!, redeemed!.outpointIndex, chain),
        principal_before: null,
        principal_after: null,
        collateral_before_bch: null,
        collateral_after_bch: null,
        interest_bp: null,
        interest_token_amount: null,
        remainder_bch: bch(input.prevout.valueSatoshis),
        closed: null,
        loan_vout: null,
        previous_txid: input.outpointTxid,
      });
    }
    return rows;
  },

  async finish(all, chain) {
    // Where each loan stood after its owner last touched it.
    interface Standing {
      txid: string;
      vout: number;
      height: Row[string];
      wallet: Row[string];
      closed: boolean;
    }
    const loans = new Map<string, Standing>();
    for (const row of all.get(this.name) ?? []) {
      const event = String(row.event);
      if (OPEN_EVENTS.includes(event)) {
        loans.set(String(row.loan_id), { txid: String(row.txid), vout: Number(row.loan_vout), height: row.height!, wallet: row.wallet_name!, closed: false });
      } else if (CLOSING_EVENTS.includes(event)) {
        const loan = loans.get(String(row.loan_id));
        if (loan) loan.closed = true;
      }
    }

    const rows: Row[] = [];
    const unspent = new Map<string, Awaited<ReturnType<ChainAccess['unspent']>>>();
    for (const [loanId, loan] of loans) {
      // Unconfirmed: nothing can have happened to it that a server would show reliably.
      if (loan.closed || typeof loan.height !== 'number') continue;
      const address = cashAddress((await chain.transaction(loan.txid)).outputs[loan.vout]!.lockingBytecode);
      if (!unspent.has(address)) unspent.set(address, await chain.unspent(address));
      if (unspent.get(address)!.some((output) => output.txid === loan.txid && output.vout === loan.vout)) continue;

      const end = await chain.memo<LoanEnd>(`moria-loan-end.${loanId}`, () => findEnd(loan.txid, loan.vout, loan.height as number, chain));
      if (!end) {
        chain.warn(`Moria loan ${loanId} is gone, but the transaction that ended it was not found; its end is missing`);
        continue;
      }
      const tx = await chain.transaction(end.txid);
      const spentBy = async (index: number) => {
        const input = tx.inputs[index];
        return input ? (await chain.transaction(binToHex(input.outpointTransactionHash))).outputs[input.outpointIndex] : undefined;
      };
      const spent = await spentBy(end.input);
      const before = moriaLoan(spent);
      const ending = end.input === 2 && spent ? loanEnding(spent, tx.inputs[2]!.unlockingBytecode, (await spentBy(1))?.token?.nft?.commitment, await spentBy(3)) : undefined;
      if (!spent || !before || ending === undefined) {
        chain.warn(`Moria loan ${loanId} was ended by ${end.txid} in a way this tool does not know; no closing row`);
        continue;
      }
      if (ending === 'repay') chain.warn(`Moria loan ${loanId} was repaid by ${end.txid}, which is not a transaction of the scanned wallets`);
      const remainder = ending === 'redeem' ? tx.outputs[4] : ending === 'sunset_redeem' ? tx.outputs[2] : undefined;
      const block = await chain.block(end.txid);
      rows.push({
        txid: end.txid,
        height: block?.height ?? null,
        timestamp: isoTime(block?.timestamp ?? null),
        wallet_name: loan.wallet,
        version: before.version.name,
        event: ending,
        loan_id: loanId,
        token_category: before.version.category,
        principal_before: before.principal,
        principal_after: 0n,
        collateral_before_bch: bch(spent.valueSatoshis),
        collateral_after_bch: bch(0n),
        interest_bp: before.interestBp,
        interest_token_amount: interestPaid(before.version, tx.outputs[2]),
        remainder_bch: bch(remainder?.valueSatoshis ?? 0n),
        closed: 'true',
        loan_vout: null,
        previous_txid: binToHex(tx.inputs[end.input]!.outpointTransactionHash),
        // Not the wallets' transaction.
        bch_delta: null,
        token_delta: null,
        tx_fee_bch: null,
      });
    }
    return rows;
  },
};
