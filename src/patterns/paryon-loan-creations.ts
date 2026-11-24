import { binToHex } from '@bitauth/libauth';
import { isBorrowingContract, loanDebt, sidecarLoanId } from '../protocols/paryon.ts';
import type { Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

/**
 * ParyonUSD loan creation (Borrowing contract, function `borrow`). The contract fixes
 * the layout: input 0 is the Borrowing contract; outputs are 0 Borrowing contract,
 * 1 price contract, 2 loan with the BCH collateral, 3 loan sidecar, 4 borrowing fee
 * (0.25 % of the loan, in BCH), 5 loan key, 6 the borrowed PUSD. One row per loan.
 */
export const paryonLoanCreations: Pattern = {
  name: 'paryon-loan-creations',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'loan_vout',
    'loan_id',
    'collateral_bch',
    'token_category',
    'token_amount',
    'borrowing_fee_bch',
    'tx_fee_bch',
  ],
  match(ctx, chain) {
    if (!isBorrowingContract(ctx.inputs[0]?.prevout) || !isBorrowingContract(ctx.outputs[0])) return [];
    const [, , loan, sidecar, fee, , borrowed] = ctx.outputs;
    const debt = loanDebt(loan);
    const loanId = sidecarLoanId(sidecar);
    // The Borrowing contract is also spent to move on to a new period; that creates no loan.
    if (!loan || debt === undefined) return [];
    if (loanId === undefined || !fee || fee.token || borrowed?.token?.amount !== debt) {
      chain.warn(`${ctx.txid} creates a Paryon loan but not in the expected layout; left out`);
      return [];
    }
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        loan_vout: loan.index,
        loan_id: loanId,
        collateral_bch: bch(loan.valueSatoshis),
        token_category: binToHex(borrowed.token.category),
        token_amount: debt,
        borrowing_fee_bch: bch(fee.valueSatoshis),
        tx_fee_bch: bch(ctx.fee),
      },
    ];
  },
};
