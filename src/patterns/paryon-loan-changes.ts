import { binToHex } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import { LOAN_FUNCTIONS, loanDebt, loanEvent, loanFunction, sidecarLoanId } from '../protocols/paryon.ts';
import type { ChainAccess, Pattern, Row } from '../types.ts';
import { bch, isoTime } from './util.ts';

const MANAGE = 0x02;
const CHANGE_INTEREST = 0x08;
/** Events that end the walk back from an owner's transaction: each has a row (or creation) of its own. */
const OWNER_EVENTS = ['borrow', 'manage'];
/** No loan has anywhere near this many events between two transactions of its owner. */
const MAX_EVENTS_BETWEEN = 10000;

interface LoanStep {
  txid: string;
  event: string;
  /** Index of the loan among the inputs and, if it stays open, among the outputs. */
  index: number;
  previousTxid: string;
  debtBefore: bigint;
  debtAfter: bigint;
  collateralBefore: bigint;
  collateralAfter: bigint;
}

/**
 * What others did to a loan before the owner spent it at `txid:vout`, oldest first:
 * every transaction between that output and the owner's previous transaction (or the
 * loan's creation). All loan functions keep the loan at the same input and output index.
 */
async function eventsByOthers(txid: string, vout: number, loanId: string, chain: ChainAccess): Promise<LoanStep[]> {
  const steps: LoanStep[] = [];
  let tx: TransactionBCH = await chain.transaction(txid);
  for (let count = 0; ; count++) {
    const event = loanEvent(tx.outputs, vout);
    if (event !== undefined && OWNER_EVENTS.includes(event)) break;
    const input = tx.inputs[vout];
    const previousTxid = input ? binToHex(input.outpointTransactionHash) : '';
    const previous = input ? await chain.transaction(previousTxid) : undefined;
    const before = previous?.outputs[input!.outpointIndex];
    const debtBefore = loanDebt(before);
    if (event === undefined || !before || debtBefore === undefined || count >= MAX_EVENTS_BETWEEN) {
      chain.warn(`Paryon loan ${loanId}: cannot follow its history back beyond ${txid}:${vout}; earlier changes are missing`);
      break;
    }
    const after = tx.outputs[vout]!;
    steps.push({
      txid,
      event,
      index: vout,
      previousTxid,
      debtBefore,
      debtAfter: loanDebt(after)!,
      collateralBefore: before.valueSatoshis,
      collateralAfter: after.valueSatoshis,
    });
    txid = previousTxid;
    vout = input!.outpointIndex;
    tx = previous!;
  }
  return steps.reverse();
}

/**
 * Every change to a ParyonUSD loan from its creation to its end, one row per
 * transaction, in order; `loan_id` matches paryon-loan-creations.csv. A row continues
 * where the previous row of the loan (or its creation) left off.
 *
 * `event` is the loan function that ran:
 *  - `manage`: the owner repaid PUSD, added or took out collateral, or repaid
 *    everything, which closes the loan and returns the collateral (`closed`).
 *  - `payInterest`: interest was taken from the collateral.
 *  - `redeem`: someone redeemed PUSD against the loan; debt and collateral both go down.
 *  - `startRedemption`, `swapInRedemption`, `swapOutRedemption`, `changeInterest`:
 *    listed for completeness, they change neither debt nor collateral.
 *
 * Only `manage` transactions involve the owner's wallet. The others are found by
 * walking back from the owner's next `manage` to the previous one, so they appear
 * once the owner has touched the loan again. A liquidated loan is never touched
 * again and gets no row.
 */
export const paryonLoanChanges: Pattern = {
  name: 'paryon-loan-changes',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'input_index',
    'loan_id',
    'token_category',
    'debt_before',
    'debt_after',
    'collateral_before_bch',
    'collateral_after_bch',
    'closed',
    'previous_txid',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    const rows: Row[] = [];
    for (const input of ctx.inputs) {
      const debtBefore = loanDebt(input.prevout);
      if (!input.prevout || debtBefore === undefined) continue;
      const loanId = sidecarLoanId(ctx.inputs[input.index + 1]?.prevout);
      const code = loanFunction(ctx.inputs[input.index + 2]?.prevout);
      if (loanId === undefined || code === undefined) {
        chain.warn(`${ctx.txid} spends a Paryon loan at input ${input.index} without sidecar and function; left out`);
        continue;
      }
      // Anything but manage is reported from the owner's next manage transaction, see above.
      // A wallet that runs such a function on someone else's loan (a redemption) is another pattern.
      if (code !== MANAGE) {
        if (code !== CHANGE_INTEREST && LOAN_FUNCTIONS[code] === undefined) {
          chain.warn(`${ctx.txid} runs unknown Paryon loan function 0x${code.toString(16)} on loan ${loanId}`);
        }
        continue;
      }
      const wallet = ctx.wallets.join('+');
      const category = binToHex(input.prevout.token!.category);
      for (const step of await eventsByOthers(input.outpointTxid, input.outpointIndex, loanId, chain)) {
        const block = await chain.block(step.txid);
        rows.push({
          txid: step.txid,
          height: block?.height ?? null,
          timestamp: isoTime(block?.timestamp ?? null),
          wallet_name: wallet,
          event: step.event,
          input_index: step.index,
          loan_id: loanId,
          token_category: category,
          debt_before: step.debtBefore,
          debt_after: step.debtAfter,
          collateral_before_bch: bch(step.collateralBefore),
          collateral_after_bch: bch(step.collateralAfter),
          closed: 'false',
          previous_txid: step.previousTxid,
          // Not paid by the owner.
          tx_fee_bch: null,
        });
      }
      // An open loan is recreated at output 1; a closed one leaves nothing behind.
      const debtAfter = loanDebt(ctx.outputs[1]);
      const closed = debtAfter === undefined;
      rows.push({
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: wallet,
        event: 'manage',
        input_index: input.index,
        loan_id: loanId,
        token_category: category,
        debt_before: debtBefore,
        debt_after: debtAfter ?? 0n,
        collateral_before_bch: bch(input.prevout.valueSatoshis),
        collateral_after_bch: bch(closed ? 0n : ctx.outputs[1]!.valueSatoshis),
        closed: closed ? 'true' : 'false',
        previous_txid: input.outpointTxid,
        tx_fee_bch: bch(ctx.fee),
      });
    }
    return rows;
  },
};
