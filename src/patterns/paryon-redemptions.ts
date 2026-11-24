import { binToHex } from '@bitauth/libauth';
import { loanDebt, loanFunction, sidecarLoanId } from '../protocols/paryon.ts';
import type { ChainAccess, Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

const REDEEM = 0x03;
const START_REDEMPTION = 0x04;
/** Redemption state sidecar: redeemer public key hash (20 bytes) + redemption price (4). */
const REDEMPTION_STATE_LENGTH = 24;
const MAX_SWAPS = 1000;

/**
 * The transaction that started a redemption, walking back from the redemption output
 * `txid:vout`. `startRedemption` creates the redemption at output 5; a swap to another
 * target loan spends and recreates it at index 3.
 */
async function findStart(txid: string, vout: number, chain: ChainAccess): Promise<{ txid?: string; swaps: number }> {
  for (let swaps = 0; swaps <= MAX_SWAPS; swaps++) {
    const tx = await chain.transaction(txid);
    if (vout === 5 && loanFunction(tx.outputs[3]) === START_REDEMPTION) return { txid, swaps };
    const input = vout === 3 ? tx.inputs[3] : undefined;
    if (!input) break;
    txid = binToHex(input.outpointTransactionHash);
    vout = input.outpointIndex;
  }
  chain.warn(`Paryon redemption at ${txid}:${vout} cannot be followed back to its start`);
  return { swaps: 0 };
}

/**
 * ParyonUSD redemptions by a wallet that redeems PUSD against someone else's loan, in
 * two rows:
 *  - `start`: the wallet locks `token_amount` PUSD in a redemption against the loan.
 *  - `finish`: about two hours later the locked PUSD is burned and the wallet is paid
 *    `bch` from the loan's collateral. `start_txid` is the row that started it.
 *
 * The contracts fix the layout of the starting transaction: inputs 1 loan, 2 loan
 * sidecar, 3 startRedemption function; outputs 5 redemption, 6 redemption state (with
 * the redeemer's public key hash), 7 the locked PUSD.
 *
 * The contracts fix the layout of the finishing transaction: inputs 0 loan, 1 loan
 * sidecar, 2 redeem function, 3 redemption, 4 redemption state, 5 the locked PUSD;
 * outputs 3 the burned PUSD, 4 the payout, 5 PUSD given back if not all was redeemed.
 * A redemption that was still pending when a new period began is cancelled instead:
 * nothing is burned and all of the PUSD comes back.
 */
export const paryonRedemptions: Pattern = {
  name: 'paryon-redemptions',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'loan_id',
    'token_category',
    'token_amount',
    'redeemed_token_amount',
    'returned_token_amount',
    'bch',
    'start_txid',
    'swaps',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    if (loanDebt(ctx.inputs[1]?.prevout) !== undefined && loanFunction(ctx.inputs[3]?.prevout) === START_REDEMPTION) {
      const loanId = sidecarLoanId(ctx.inputs[2]?.prevout);
      const stateNft = ctx.outputs[6]?.token?.nft;
      const lockedToken = ctx.outputs[7]?.token;
      if (loanId === undefined || stateNft?.commitment.length !== REDEMPTION_STATE_LENGTH || !lockedToken) {
        chain.warn(`${ctx.txid} starts a Paryon redemption but not in the expected layout; left out`);
        return [];
      }
      // The payout will go to this public key hash; it is the wallet's redemption if the wallet owns that address.
      const payoutBytecode = `76a914${binToHex(stateNft.commitment.subarray(0, 20))}88ac`;
      const own = [...ctx.inputs.map((input) => input.prevout), ...ctx.outputs].some(
        (output) => output?.owner && binToHex(output.lockingBytecode) === payoutBytecode,
      );
      if (!own) return [];
      return [
        {
          txid: ctx.txid,
          height: ctx.height,
          timestamp: isoTime(ctx.timestamp),
          wallet_name: ctx.wallets.join('+'),
          event: 'start',
          loan_id: loanId,
          token_category: binToHex(lockedToken.category),
          token_amount: lockedToken.amount,
          redeemed_token_amount: null,
          returned_token_amount: null,
          bch: null,
          start_txid: ctx.txid,
          swaps: null,
          tx_fee_bch: bch(ctx.fee),
        },
      ];
    }
    const [loan, sidecar, fn, redemption, state, locked] = ctx.inputs;
    if (loanDebt(loan?.prevout) === undefined || loanFunction(fn?.prevout) !== REDEEM) return [];
    const loanId = sidecarLoanId(sidecar?.prevout);
    const stateNft = state?.prevout?.token?.nft;
    const payout = ctx.outputs[4];
    const lockedToken = locked?.prevout?.token;
    if (loanId === undefined || !redemption || stateNft?.commitment.length !== REDEMPTION_STATE_LENGTH || !payout || !lockedToken) {
      chain.warn(`${ctx.txid} finishes a Paryon redemption but not in the expected layout; left out`);
      return [];
    }
    // Someone else's redemption (for example against a loan of this wallet) is not this wallet's trade.
    if (!payout.owner) return [];
    const burned = ctx.outputs[3]?.token?.amount ?? 0n;
    const start = await findStart(redemption.outpointTxid, redemption.outpointIndex, chain);
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        event: 'finish',
        loan_id: loanId,
        token_category: binToHex(lockedToken.category),
        token_amount: lockedToken.amount,
        redeemed_token_amount: burned,
        returned_token_amount: lockedToken.amount - burned,
        bch: bch(payout.valueSatoshis),
        start_txid: start.txid ?? null,
        swaps: start.swaps,
        tx_fee_bch: bch(ctx.fee),
      },
    ];
  },
};
