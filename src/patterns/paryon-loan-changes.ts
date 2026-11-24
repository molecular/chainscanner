import { binToHex } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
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

/** A row for something others did to a loan. */
async function rowOf(step: LoanStep, loanId: string, wallet: Row[string], category: Row[string], chain: ChainAccess, closed = false): Promise<Row> {
  const block = await chain.block(step.txid);
  return {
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
    closed: closed ? 'true' : 'false',
    previous_txid: step.previousTxid,
    // Not paid by the owner.
    tx_fee_bch: null,
  };
}

/** Where a loan ended without its owner; stored in the cache, so plain JSON. */
interface LoanEnd {
  txid: string;
  /** Index of the loan among the inputs of that transaction. */
  input: number;
}

/**
 * The transaction that ended the loan last seen at `txid:vout`, i.e. spent it without
 * creating it anew. There is no way to ask a server who spent an output, and all
 * loans share one address, so this reads that address's history from `fromHeight` on.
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
  for (let count = 0; count < MAX_EVENTS_BETWEEN; count++) {
    const next = spenders.get(`${txid}:${vout}`);
    if (!next) return undefined;
    // A loan that stays open is created anew at the index it was spent at.
    if (loanDebt((await chain.transaction(next.txid)).outputs[next.input]) === undefined) return next;
    [txid, vout] = [next.txid, next.input];
  }
  return undefined;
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
 *  - `liquidate`: the loan was liquidated, which ends it (`closed`).
 *
 * Only `manage` transactions involve the owner's wallet. What others did is found by
 * walking back: from the owner's next `manage`, or, for what happened since the
 * owner last touched the loan, from the loan as it stands now (those rows come at
 * the end of the file). A loan that others ended, by liquidation or by redeeming
 * all of it, gets a closing row with debt and collateral at zero; whatever the
 * owner gets back from it is a plain receive in their wallet.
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
        rows.push(await rowOf(step, loanId, wallet, category, chain));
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

  async finish(all, chain) {
    // Where each loan stood after its owner last touched it: the creation, then each manage.
    interface Standing {
      txid: string;
      vout: number;
      height: Row[string];
      wallet: Row[string];
      category: Row[string];
      closed: boolean;
    }
    const loans = new Map<string, Standing>();
    for (const row of all.get('paryon-loan-creations') ?? []) {
      loans.set(String(row.loan_id), { txid: String(row.txid), vout: Number(row.loan_vout), height: row.height!, wallet: row.wallet_name!, category: row.token_category!, closed: false });
    }
    for (const row of all.get(this.name) ?? []) {
      if (row.event !== 'manage') continue;
      // An open loan is recreated at output 1.
      loans.set(String(row.loan_id), { txid: String(row.txid), vout: 1, height: row.height!, wallet: row.wallet_name!, category: row.token_category!, closed: row.closed === 'true' });
    }

    const rows: Row[] = [];
    const unspent = new Map<string, Awaited<ReturnType<ChainAccess['unspent']>>>();
    for (const [loanId, loan] of loans) {
      // Unconfirmed: nothing can have happened to it that a server would show reliably.
      if (loan.closed || typeof loan.height !== 'number') continue;
      const sidecar = (await chain.transaction(loan.txid)).outputs[loan.vout + 1];
      if (!sidecar) continue;
      // The sidecar's token category is the loan id, so the unspent sidecar shows where the loan is now.
      const address = cashAddress(sidecar.lockingBytecode);
      if (!unspent.has(address)) unspent.set(address, await chain.unspent(address));
      const now = unspent.get(address)!.find((output) => output.tokenCategory === loanId);
      if (now) {
        if (now.txid === loan.txid) continue;
        for (const step of await eventsByOthers(now.txid, now.vout - 1, loanId, chain)) rows.push(await rowOf(step, loanId, loan.wallet, loan.category, chain));
        continue;
      }
      const end = await chain.memo<LoanEnd>(`paryon-loan-end.${loanId}`, () => findEnd(loan.txid, loan.vout, loan.height as number, chain));
      if (!end) {
        chain.warn(`Paryon loan ${loanId} is gone, but the transaction that ended it was not found; its last changes are missing`);
        continue;
      }
      const tx = await chain.transaction(end.txid);
      const spent = tx.inputs[end.input]!;
      const previousTxid = binToHex(spent.outpointTransactionHash);
      for (const step of await eventsByOthers(previousTxid, spent.outpointIndex, loanId, chain)) rows.push(await rowOf(step, loanId, loan.wallet, loan.category, chain));
      const before = (await chain.transaction(previousTxid)).outputs[spent.outpointIndex]!;
      const fn = tx.inputs[end.input + 2];
      const code = fn ? loanFunction((await chain.transaction(binToHex(fn.outpointTransactionHash))).outputs[fn.outpointIndex]) : undefined;
      const debtBefore = loanDebt(before);
      if (code === undefined || debtBefore === undefined) {
        chain.warn(`Paryon loan ${loanId} was ended by ${end.txid}, which is not a loan function this tool knows; no closing row`);
        continue;
      }
      rows.push(
        await rowOf(
          {
            txid: end.txid,
            event: LOAN_FUNCTIONS[code] ?? `function-0x${code.toString(16).padStart(2, '0')}`,
            index: end.input,
            previousTxid,
            debtBefore,
            debtAfter: 0n,
            collateralBefore: before.valueSatoshis,
            collateralAfter: 0n,
          },
          loanId,
          loan.wallet,
          loan.category,
          chain,
          true,
        ),
      );
    }
    return rows;
  },
};
