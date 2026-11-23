import { binToHex } from '@bitauth/libauth';
import { LOAN_FUNCTIONS, loanDebt, loanEvent, loanFunction, sidecarLoanId } from '../paryon.ts';
import type { Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

const MANAGE = 0x02;
/** Changing the interest rate moves neither collateral nor debt, so there is nothing to report. */
const CHANGE_INTEREST = 0x08;

/**
 * ParyonUSD loan changed by its owner (loan function `manage`): PUSD repaid, collateral
 * added or taken out, or all of the debt repaid, which closes the loan and returns the
 * collateral. One row per transaction; `loan_id` matches paryon-loan-creations.csv.
 *
 * The contract fixes the layout: inputs 0 price contract, 1 loan, 2 loan sidecar,
 * 3 manage function, 4 loan key. If the loan stays open it is recreated at output 1;
 * repaid PUSD is burned in an OP_RETURN output.
 *
 * `previous_event` says what the transaction that the loan output came from did to
 * the loan: `borrow` or a loan function. Anything but borrow, manage and changeInterest
 * there means others have changed the loan in between (interest taken from the
 * collateral, a redemption), which this file does not show.
 */
export const paryonLoanChanges: Pattern = {
  name: 'paryon-loan-changes',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'input_index',
    'loan_id',
    'token_category',
    'repaid_token_amount',
    'debt_before',
    'debt_after',
    'collateral_before_bch',
    'collateral_after_bch',
    'closed',
    'previous_txid',
    'previous_event',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    const rows = [];
    for (const input of ctx.inputs) {
      const debtBefore = loanDebt(input.prevout);
      if (!input.prevout || debtBefore === undefined) continue;
      const loanId = sidecarLoanId(ctx.inputs[input.index + 1]?.prevout);
      const code = loanFunction(ctx.inputs[input.index + 2]?.prevout);
      if (loanId === undefined || code === undefined) {
        chain.warn(`${ctx.txid} spends a Paryon loan at input ${input.index} without sidecar and function; left out`);
        continue;
      }
      if (code === CHANGE_INTEREST) continue;
      if (code !== MANAGE) {
        const name = LOAN_FUNCTIONS[code] ?? `0x${code.toString(16)}`;
        chain.warn(`${ctx.txid} runs Paryon loan function ${name} on loan ${loanId}, which is not reported yet`);
        continue;
      }
      // An open loan is recreated at output 1; a closed one leaves nothing behind.
      const debtAfter = loanDebt(ctx.outputs[1]);
      const closed = debtAfter === undefined;
      const parent = await chain.transaction(input.outpointTxid);
      const previousEvent = loanEvent(parent.outputs, input.outpointIndex) ?? 'unknown';
      if (!['borrow', 'manage', 'changeInterest'].includes(previousEvent)) {
        chain.warn(
          `Paryon loan ${loanId} was changed by ${previousEvent} in ${input.outpointTxid} before ${ctx.txid}; ` +
            'changes made by others are not reported',
        );
      }
      rows.push({
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        input_index: input.index,
        loan_id: loanId,
        token_category: binToHex(input.prevout.token!.category),
        repaid_token_amount: debtBefore - (debtAfter ?? 0n),
        debt_before: debtBefore,
        debt_after: debtAfter ?? 0n,
        collateral_before_bch: bch(input.prevout.valueSatoshis),
        collateral_after_bch: bch(closed ? 0n : ctx.outputs[1]!.valueSatoshis),
        closed: closed ? 'true' : 'false',
        previous_txid: input.outpointTxid,
        previous_event: previousEvent,
        tx_fee_bch: bch(ctx.fee),
      });
    }
    return rows;
  },
};
