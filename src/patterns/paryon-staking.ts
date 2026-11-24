import { binToHex } from '@bitauth/libauth';
import { PUSD_CATEGORIES, STABILITY_POOL_CATEGORIES, isPoolContract, poolFunction, pusdAmount, stakingReceipt } from '../protocols/paryon.ts';
import type { Pattern, Row, TxInput, TxOutput } from '../types.ts';
import { bch, isoTime } from './util.ts';

const ADD = 0x01;
const WITHDRAW = 0x04;

/**
 * PUSD staked in the ParyonUSD stability pool, from deposit to withdrawal. The stake
 * is a receipt NFT in the wallet; each row spends one receipt and/or creates the next,
 * and `previous_txid` is the transaction the spent receipt came from.
 *
 * `event`:
 *  - `stake` (pool function AddLiquidity): the wallet pays `staked_after` PUSD into the pool.
 *  - `claim` (Payout contract of a past epoch): the wallet is paid `bch`, its share of
 *    that epoch's earnings. If the pool spent PUSD on liquidations in that epoch the
 *    stake shrinks (`staked_after` < `staked_before`); the BCH it bought is part of `bch`.
 *  - `unstake` (pool function WithdrawFromPool): the wallet gets `returned_token_amount`
 *    PUSD back, which is less than `staked_before` if the pool spent PUSD on
 *    liquidations in the running epoch, plus `bch` earned in the running epoch.
 *
 * `bch` is the earnings only: the amount the contract's balance went down by, not the
 * value of the output it is paid to, which can include change.
 */
export const paryonStaking: Pattern = {
  name: 'paryon-staking',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'token_category',
    'staked_before',
    'staked_after',
    'returned_token_amount',
    'bch',
    'epoch',
    'previous_txid',
    'tx_fee_bch',
  ],
  match(ctx, chain) {
    const contract = ctx.inputs[0]?.prevout;
    if (!contract || !isPoolContract(contract) || !isPoolContract(ctx.outputs[0])) return [];
    // The token of the same deployment as the pool.
    const deployment = STABILITY_POOL_CATEGORIES.indexOf(binToHex(contract.token!.category));
    const row = (event: string, fields: Partial<Row>): Row => ({
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: ctx.wallets.join('+'),
      event,
      token_category: PUSD_CATEGORIES[deployment]!,
      staked_before: 0n,
      staked_after: 0n,
      returned_token_amount: 0n,
      bch: bch(0n),
      epoch: null,
      previous_txid: null,
      ...fields,
      tx_fee_bch: bch(ctx.fee),
    });
    const paidOut = contract.valueSatoshis - ctx.outputs[0]!.valueSatoshis;
    const spent = (input: TxInput | undefined) => (input?.prevout?.owner ? stakingReceipt(input.prevout) : undefined);
    const received = (output: TxOutput | undefined) => (output?.owner ? stakingReceipt(output) : undefined);

    const fn = poolFunction(ctx.inputs[2]?.prevout);
    if (fn === ADD) {
      // Inputs: 0 pool, 1 pool sidecar holding the staked PUSD, 2 function. Outputs: 3 receipt.
      const receipt = received(ctx.outputs[3]);
      const added = (pusdAmount(ctx.outputs[1]) ?? 0n) - (pusdAmount(ctx.inputs[1]?.prevout) ?? 0n);
      if (!receipt) return [];
      if (receipt.amount !== added) chain.warn(`${ctx.txid}: Paryon staking receipt does not match the PUSD added to the pool`);
      return [row('stake', { staked_after: receipt.amount, epoch: receipt.epoch })];
    }
    if (fn === WITHDRAW) {
      // Inputs: 3 receipt. Outputs: 3 the PUSD given back; earnings leave the pool's balance.
      const receipt = spent(ctx.inputs[3]);
      const returned = (pusdAmount(ctx.inputs[1]?.prevout) ?? 0n) - (pusdAmount(ctx.outputs[1]) ?? 0n);
      if (!receipt) return [];
      return [
        row('unstake', {
          staked_before: receipt.amount,
          returned_token_amount: returned,
          bch: bch(paidOut),
          epoch: receipt.epoch,
          previous_txid: ctx.inputs[3]!.outpointTxid,
        }),
      ];
    }
    if (fn === undefined) {
      // Payout contract: inputs 0 payout, 1 receipt; outputs 0 payout, 1 receipt for the next epoch.
      const receipt = spent(ctx.inputs[1]);
      const next = received(ctx.outputs[1]);
      if (!receipt || !next) return [];
      return [
        row('claim', {
          staked_before: receipt.amount,
          staked_after: next.amount,
          bch: bch(paidOut),
          epoch: receipt.epoch,
          previous_txid: ctx.inputs[1]!.outpointTxid,
        }),
      ];
    }
    return [];
  },
};
