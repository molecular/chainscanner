import { binToHex } from '@bitauth/libauth';
import { poolLockingBytecode, summonedOwner } from '../cauldron.ts';
import { cashAddress } from '../derive.ts';
import type { Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

/**
 * Cauldron pool creation: carries an `OP_RETURN "SUMMON" <owner pkh>` output and one
 * or more outputs to that owner's pool contract. One row per pool.
 */
export const cauldronPoolCreations: Pattern = {
  name: 'cauldron-pool-creations',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'pool_vout',
    'pool_address',
    'owner_pkh',
    'bch',
    'token_category',
    'token_amount',
    'tx_fee_bch',
    'pools_in_tx',
  ],
  match(ctx, chain) {
    const ownerPkh = summonedOwner(ctx.outputs);
    if (ownerPkh === undefined) return [];
    const poolBytecode = binToHex(poolLockingBytecode(ownerPkh));
    const pools = ctx.outputs.filter((output) => output.token && binToHex(output.lockingBytecode) === poolBytecode);
    if (pools.length === 0) chain.warn(`${ctx.txid} has a SUMMON marker but no output to the owner's pool contract`);
    return pools.map((pool) => ({
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: ctx.wallets.join('+'),
      pool_vout: pool.index,
      pool_address: cashAddress(pool.lockingBytecode),
      owner_pkh: ownerPkh,
      bch: bch(pool.valueSatoshis),
      token_category: binToHex(pool.token!.category),
      token_amount: pool.token!.amount,
      tx_fee_bch: bch(ctx.fee),
      pools_in_tx: pools.length,
    }));
  },
};
