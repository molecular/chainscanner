import { decodeAuthenticationInstructions } from '@bitauth/libauth';
import type { Pattern, TxContext } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** SIGHASH_ALL | SIGHASH_FORKID | SIGHASH_ANYONECANPAY: "I pay this coin if exactly these outputs are paid". */
const PLEDGE_SIGHASH = 0xc1;

/** The signing type of an input that spends a plain address: the last byte of its signature. */
function signingType(unlockingBytecode: Uint8Array): number | undefined {
  const first = decodeAuthenticationInstructions(unlockingBytecode)[0];
  const signature = first && 'data' in first ? first.data : undefined;
  return signature?.at(-1);
}

/**
 * True if every input commits to all outputs but leaves the other inputs open. That is
 * how the pledges of a Flipstarter campaign are signed: each pledger signs their own
 * coin for the campaign's payout, and the transaction is put together once the pledges
 * add up.
 */
export function isAssuranceContract(ctx: TxContext): boolean {
  return ctx.inputs.length > 0 && ctx.inputs.every((input) => signingType(ctx.tx.inputs[input.index]!.unlockingBytecode) === PLEDGE_SIGHASH);
}

/**
 * Flipstarter campaigns the scanned wallets pledged to, one row per payout transaction:
 * the campaign reached its goal and all pledges were paid out to its recipients in one
 * transaction. A pledge that was never collected leaves no trace on chain.
 *
 * `pledges` is the number of coins in the transaction and `raised_bch` what the
 * recipients got. `wallet_pledges` coins worth `pledged_bch` came from scanned wallets.
 * `bch_delta` is the wallets' balance change (minus the pledge, unless a wallet is also
 * a recipient), `tx_fee_bch` the fee of the whole transaction.
 */
export const flipstarter: Pattern = {
  name: 'flipstarter',
  // Recognised by shape alone: patterns that recognise a contract come first.
  tier: 1,
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'pledges', 'raised_bch', 'wallet_pledges', 'pledged_bch', 'bch_delta', 'tx_fee_bch'],
  match(ctx) {
    const spent = ctx.inputs.flatMap((input) => (input.prevout?.owner ? [input.prevout] : []));
    if (spent.length === 0 || !isAssuranceContract(ctx)) return [];
    if (ctx.inputs.some((input) => input.prevout?.token) || ctx.outputs.some((output) => output.token)) return [];
    const sum = (outputs: { valueSatoshis: bigint }[]) => outputs.reduce((total, output) => total + output.valueSatoshis, 0n);
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        pledges: ctx.inputs.length,
        raised_bch: bch(sum(ctx.outputs)),
        wallet_pledges: spent.length,
        pledged_bch: bch(sum(spent)),
        bch_delta: bch(ctx.walletDelta.satoshis),
        tx_fee_bch: bch(ctx.fee),
      },
    ];
  },
};
