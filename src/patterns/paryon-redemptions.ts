import { binToHex } from '@bitauth/libauth';
import { loanDebt, loanFunction, sidecarLoanId } from '../paryon.ts';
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
 * ParyonUSD redemption finished for a wallet that redeemed PUSD against someone else's
 * loan: the PUSD locked when the redemption was started is burned and the wallet is
 * paid BCH from the loan's collateral. One row per redemption, from the finishing
 * transaction; `start_txid` is the transaction in which the wallet gave the PUSD.
 *
 * The contracts fix the layout of the finishing transaction: inputs 0 loan, 1 loan
 * sidecar, 2 redeem function, 3 redemption, 4 redemption state, 5 the locked PUSD;
 * outputs 3 the burned PUSD, 4 the payout, 5 PUSD given back if not all was redeemed.
 * A redemption that was still pending when a new period began is cancelled instead:
 * nothing is burned and all of the PUSD comes back.
 *
 * A redemption that was started but not finished yet has no row.
 */
export const paryonRedemptions: Pattern = {
  name: 'paryon-redemptions',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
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
