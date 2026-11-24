import { binToHex } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import { offerLockingBytecode, parseOfferAnnouncement, parseOfferSpend } from '../protocols/tapswap.ts';
import type { Offer } from '../protocols/tapswap.ts';
import type { Pattern, Row, TxOutput } from '../types.ts';
import { bch, isoTime } from './util.ts';

/**
 * TapSwap offers (announced with an `MPSW` OP_RETURN, see ../protocols/tapswap.ts) made or
 * taken by the scanned wallets. One row per offer and transaction:
 *  - `create`: a wallet locks what it offers in the contract. Nothing changes hands yet.
 *  - `cancel`: the maker takes the offer back.
 *  - `take`: the offer is taken: the taker gets what was offered and pays the maker
 *    what they wanted (output at the offer's input index), plus the marketplace fee.
 *    `role` says which side the scanned wallets are on.
 *
 * `offered_*` is what the contract output holds, `wanted_*` what the maker asked for.
 * `platform_fee_bch` is the fee set in the offer; it is only paid when the offer is
 * taken, by the taker. `bch_delta` is the wallets' balance change in the transaction.
 */
export const tapSwap: Pattern = {
  name: 'tapswap',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'role',
    'offer_address',
    'offer_txid',
    'offered_bch',
    'offered_token_category',
    'offered_token_amount',
    'offered_nft_count',
    'offered_nft_commitment',
    'wanted_bch',
    'wanted_token_category',
    'wanted_token_amount',
    'wanted_nft_commitment',
    'platform_fee_bch',
    'bch_delta',
    'tx_fee_bch',
  ],
  match(ctx, chain) {
    const rows: Row[] = [];
    const funded = ctx.inputs.some((input) => input.prevout?.owner);
    const row = (event: string, role: string, offer: Offer, held: TxOutput, offerTxid: string): Row => ({
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: ctx.wallets.join('+'),
      event,
      role,
      offer_address: cashAddress(held.lockingBytecode),
      offer_txid: offerTxid,
      offered_bch: bch(held.valueSatoshis),
      offered_token_category: held.token ? binToHex(held.token.category) : null,
      offered_token_amount: held.token ? held.token.amount : null,
      offered_nft_count: held.token ? (held.token.nft ? 1 : 0) : null,
      offered_nft_commitment: held.token?.nft ? binToHex(held.token.nft.commitment) : null,
      wanted_bch: bch(offer.wantSats),
      wanted_token_category: offer.wantCategory || null,
      wanted_token_amount: offer.wantCategory ? offer.wantAmount : null,
      wanted_nft_commitment: offer.wantCommitment || null,
      platform_fee_bch: bch(offer.feeSats),
      bch_delta: bch(ctx.walletDelta.satoshis),
      // Paid by whoever funds the transaction.
      tx_fee_bch: funded ? bch(ctx.fee) : null,
    });

    for (const input of ctx.inputs) {
      const offer = parseOfferSpend(ctx.tx.inputs[input.index]!.unlockingBytecode);
      if (!offer || !input.prevout) continue;
      if (offer.kind === 'cancel') {
        rows.push(row('cancel', 'maker', offer, input.prevout, input.outpointTxid));
        continue;
      }
      // The contract makes the output at the offer's index pay the maker.
      const roles = [...(ctx.outputs[input.index]?.owner ? ['maker'] : []), ...(funded ? ['taker'] : [])];
      if (roles.length > 0) rows.push(row('take', roles.join('+'), offer, input.prevout, input.outpointTxid));
    }

    if (funded) {
      for (const output of ctx.outputs) {
        const announcement = parseOfferAnnouncement(output.lockingBytecode);
        if (!announcement) continue;
        if (!announcement.offer) {
          chain.warn(`${ctx.txid} announces a TapSwap offer of unknown contract ${announcement.contractId}; left out`);
          continue;
        }
        const locking = binToHex(offerLockingBytecode(announcement.offer));
        const held = ctx.outputs.find((candidate) => binToHex(candidate.lockingBytecode) === locking);
        if (!held) {
          chain.warn(`${ctx.txid} announces a TapSwap offer but no output holds it; left out`);
          continue;
        }
        rows.push(row('create', 'maker', announcement.offer, held, ctx.txid));
      }
    }
    return rows;
  },
};
