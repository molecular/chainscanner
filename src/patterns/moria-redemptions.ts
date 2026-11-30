import { loanEnding, minterVersion, moriaLoan } from '../protocols/moria.ts';
import type { Pattern } from '../types.ts';
import { interestPaid, loanOrigin } from './moria-loans.ts';
import { bch, isoTime } from './util.ts';

/**
 * A scanned wallet ending someone's Moria loan the way anyone can, which trades MUSD
 * for BCH:
 *  - `redeem` (v1) / `sunset_redeem` (v0): the wallet pays the loan's debt in MUSD and
 *    gets collateral worth that much at the oracle's price; `remainder_bch` goes to the
 *    borrower.
 *  - `liquidate`: the collateral no longer covered the debt with the required margin;
 *    the wallet pays the debt and gets all of the collateral.
 *
 * `principal` and `interest_token_amount` are what the wallet paid, in MUSD base units
 * (1 MUSD = 100); `collateral_bch` is what the loan held. What the wallet got out of
 * it is in `bch_delta` (fee included) and `token_delta` (MUSD). `loan_id` is the
 * transaction that created the loan. A loan of the wallet itself that it ends this
 * way also gets its closing row in moria-loans.csv.
 */
export const moriaRedemptions: Pattern = {
  name: 'moria-redemptions',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'version',
    'event',
    'loan_id',
    'token_category',
    'principal',
    'interest_token_amount',
    'collateral_bch',
    'remainder_bch',
    'bch_delta',
    'token_delta',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    const version = minterVersion(ctx.inputs[0]?.prevout);
    const spent = ctx.inputs[2];
    const loan = version ? moriaLoan(spent?.prevout) : undefined;
    // A loan that is created anew at output 2 is refinanced, not ended.
    if (!version || !loan || moriaLoan(ctx.outputs[2])) return [];
    if (!ctx.inputs.some((input) => input.prevout?.owner)) return [];
    const ending = loanEnding(spent!.prevout!, ctx.tx.inputs[2]!.unlockingBytecode, ctx.inputs[1]?.prevout?.token?.nft?.commitment, ctx.inputs[3]?.prevout);
    // A repayment is the borrower's own: moria-loans.
    if (ending === undefined || ending === 'repay') return [];
    const remainder = ending === 'redeem' ? ctx.outputs[4] : ending === 'sunset_redeem' ? ctx.outputs[2] : undefined;
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        version: version.name,
        event: ending,
        loan_id: await loanOrigin(spent!.outpointTxid, spent!.outpointIndex, chain),
        token_category: version.category,
        principal: loan.principal,
        interest_token_amount: interestPaid(version, ctx.outputs[2]),
        collateral_bch: bch(spent!.prevout!.valueSatoshis),
        remainder_bch: bch(remainder?.valueSatoshis ?? 0n),
        bch_delta: bch(ctx.walletDelta.satoshis),
        token_delta: ctx.walletDelta.tokens.get(version.category) ?? 0n,
        tx_fee_bch: bch(ctx.fee),
      },
    ];
  },
};
