import { binToHex } from '@bitauth/libauth';
import type { Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** The output every CashFusion transaction carries: OP_RETURN "FUZ\0" and a 32-byte session hash. */
const FUSION_MARKER = /^6a0446555a0020[0-9a-f]{64}$/;

/**
 * CashFusion transactions of the scanned wallets, one row per transaction: several
 * wallets of different people each put coins in and get coins of other sizes back,
 * so that inputs and outputs can no longer be linked. For the wallet it is a transfer
 * to itself.
 *
 * `wallet_inputs` coins worth `bch_in` went in and `wallet_outputs` coins worth
 * `bch_out` came back; `bch_delta` is the difference, the wallet's share of the fee.
 * `tx_fee_bch` is the fee of the whole transaction, shared by all participants.
 */
export const cashFusion: Pattern = {
  name: 'cashfusion',
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'wallet_inputs', 'wallet_outputs', 'bch_in', 'bch_out', 'bch_delta', 'tx_fee_bch'],
  match(ctx) {
    if (!ctx.outputs.some((output) => output.valueSatoshis === 0n && FUSION_MARKER.test(binToHex(output.lockingBytecode)))) return [];
    const spent = ctx.inputs.flatMap((input) => (input.prevout?.owner ? [input.prevout] : []));
    const received = ctx.outputs.filter((output) => output.owner);
    const sum = (outputs: { valueSatoshis: bigint }[]) => outputs.reduce((total, output) => total + output.valueSatoshis, 0n);
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        wallet_inputs: spent.length,
        wallet_outputs: received.length,
        bch_in: bch(sum(spent)),
        bch_out: bch(sum(received)),
        bch_delta: bch(ctx.walletDelta.satoshis),
        tx_fee_bch: bch(ctx.fee),
      },
    ];
  },
};
