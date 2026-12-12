import type { Pattern } from '../types.ts';
import { bch, isoTime, walletChanges } from './util.ts';

/**
 * Every confirmed transaction of every scanned wallet, as a wallet's own history shows
 * it: one row per transaction and wallet. `bch_delta` is the wallet's BCH balance change
 * (a payment includes the fee) and can be 0. `tx_fee_bch` is the fee of the whole
 * transaction, as in the other files, whoever paid it. `owns_all_inputs` says whether
 * this wallet owns every input: only then is it certain that the wallet paid that fee,
 * and paid it alone. Who paid the fee of a transaction with inputs of several owners
 * depends on the protocol; the wallet's share is never more than what it lost
 * (`-bch_delta`).
 * `received_at` lists the wallet's addresses the transaction pays to, in output order,
 * separated by a space.
 *
 * Side information like block-order: the rows account for nothing.
 */
export const walletHistory: Pattern = {
  name: 'wallet-history',
  observer: true,
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'bch_delta', 'tx_fee_bch', 'owns_all_inputs', 'received_at'],
  match(ctx) {
    if (ctx.height === null || ctx.timestamp === null) return [];
    return walletChanges(ctx).map((change) => {
      const ownsAll = ctx.inputs.length > 0 && ctx.inputs.every((input) => input.prevout?.owner?.wallet === change.wallet);
      return {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: change.wallet,
        bch_delta: bch(change.satoshis),
        tx_fee_bch: ctx.fee === null || ctx.inputs.length === 0 ? null : bch(ctx.fee),
        owns_all_inputs: ownsAll ? 'true' : 'false',
        received_at: [...new Set(ctx.outputs.flatMap((output) => (output.owner?.wallet === change.wallet ? [output.owner.address] : [])))].join(' '),
      };
    });
  },
};
