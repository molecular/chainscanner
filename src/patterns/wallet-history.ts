import type { Pattern } from '../types.ts';
import { bch, isoTime, walletChanges } from './util.ts';

/**
 * Every confirmed transaction of every scanned wallet, as a wallet's own history shows
 * it: one row per transaction and wallet. `bch_delta` is the wallet's BCH balance change
 * (a payment includes the fee) and can be 0. `tx_fee_bch` is the fee of the transaction
 * and is only set when this wallet owns every input, i.e. paid the fee alone.
 *
 * Side information like block-order: the rows account for nothing.
 */
export const walletHistory: Pattern = {
  name: 'wallet-history',
  observer: true,
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'bch_delta', 'tx_fee_bch'],
  match(ctx) {
    if (ctx.height === null || ctx.timestamp === null) return [];
    return walletChanges(ctx).map((change) => {
      const paidAlone = ctx.inputs.length > 0 && ctx.inputs.every((input) => input.prevout?.owner?.wallet === change.wallet);
      return {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: change.wallet,
        bch_delta: bch(change.satoshis),
        tx_fee_bch: paidAlone ? bch(ctx.fee) : null,
      };
    });
  },
};
