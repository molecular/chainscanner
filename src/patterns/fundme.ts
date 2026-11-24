import { binToHex } from '@bitauth/libauth';
import { campaign, pledgeReceipt } from '../protocols/fundme.ts';
import type { Campaign, PledgeReceipt } from '../protocols/fundme.ts';
import type { Pattern, Row } from '../types.ts';
import { bch, isoTime } from './util.ts';

/**
 * FundMe.cash pledges of the scanned wallets, one row per pledge and transaction:
 *  - `pledge`: a wallet pays `bch` into a campaign and gets a receipt NFT.
 *  - `refund`: a wallet hands in a receipt and gets `bch` back from the campaign.
 *
 * `campaign_id` and `pledge_id` identify the pledge and link the two rows.
 * `bch_delta` is the wallets' balance change in the whole transaction.
 *
 * A pledge without a refund row is either still refundable or the campaign has paid
 * out to its owner; that payout does not involve the pledger and is not reported.
 */
export const fundMe: Pattern = {
  name: 'fundme',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'campaign_id',
    'pledge_id',
    'bch',
    'campaign_goal_bch',
    'campaign_end_height',
    'bch_delta',
    'tx_fee_bch',
  ],
  match(ctx, chain) {
    const rows: Row[] = [];
    const row = (event: string, target: Campaign, receipt: PledgeReceipt, sats: bigint): Row => ({
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: ctx.wallets.join('+'),
      event,
      campaign_id: target.id,
      pledge_id: receipt.pledgeId,
      bch: bch(sats),
      campaign_goal_bch: bch(target.goalSats),
      campaign_end_height: target.endHeight,
      bch_delta: bch(ctx.walletDelta.satoshis),
      tx_fee_bch: bch(ctx.fee),
    });
    const paidByWallets = ctx.inputs.some((input) => input.prevout?.owner);

    for (const input of ctx.inputs) {
      const before = campaign(input.prevout);
      if (!before || !input.prevout || input.prevout.owner) continue;
      // The campaign carries on at the address it came from; pledging keeps it at the same index.
      const locking = binToHex(input.prevout.lockingBytecode);
      const after = ctx.outputs.find((output) => campaign(output)?.id === before.id && binToHex(output.lockingBytecode) === locking);
      if (!after) continue;
      const change = after.valueSatoshis - input.prevout.valueSatoshis;
      const handedIn = ctx.inputs.flatMap((spent) => {
        const receipt = spent.prevout?.owner ? pledgeReceipt(spent.prevout) : undefined;
        return receipt?.campaignId === before.id ? [receipt] : [];
      });
      const received = ctx.outputs.flatMap((output) => {
        const receipt = output.owner ? pledgeReceipt(output) : undefined;
        return receipt?.campaignId === before.id ? [receipt] : [];
      });
      if (handedIn.length === 1 && received.length === 0 && change === -handedIn[0]!.sats) {
        rows.push(row('refund', before, handedIn[0]!, -change));
      } else if (handedIn.length === 0 && received.length === 1 && change === received[0]!.sats && paidByWallets) {
        rows.push(row('pledge', before, received[0]!, change));
      } else if (handedIn.length + received.length > 0) {
        chain.warn(`${ctx.txid} touches FundMe campaign ${before.id} with a receipt of a scanned wallet, but not as a pledge or refund; left out`);
      }
    }
    return rows;
  },
};
