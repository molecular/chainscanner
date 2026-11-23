import { binToHex } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import { announcedOwner, poolLockingBytecode } from '../pools.ts';
import type { PoolContract } from '../pools.ts';
import type { Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

const isP2sh32 = (lockingBytecode: Uint8Array) =>
  lockingBytecode.length === 35 && lockingBytecode[0] === 0xaa && lockingBytecode[1] === 0x20 && lockingBytecode[34] === 0x87;

/**
 * Pool creation: carries an `OP_RETURN <marker> <owner pkh>` output and one or more
 * token outputs to a pool contract of that owner. One row per pool.
 */
export function poolCreations(contract: PoolContract): Pattern {
  return {
    name: `${contract.name}-pool-creations`,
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
      const ownerPkh = announcedOwner(contract, ctx.outputs);
      if (ownerPkh === undefined) return [];
      const poolBytecodes = new Set(contract.scripts(ownerPkh).map((script) => binToHex(poolLockingBytecode(script))));
      const pools = ctx.outputs.filter((output) => output.token && poolBytecodes.has(binToHex(output.lockingBytecode)));
      if (pools.length === 0) {
        chain.warn(`${ctx.txid} has a ${contract.marker} marker but no output to a pool contract of the owner`);
      }
      // Tokens sent to some other script next to the marker: likely a pool variant not known here.
      for (const output of ctx.outputs) {
        if (output.token && isP2sh32(output.lockingBytecode) && !pools.includes(output)) {
          chain.warn(`${ctx.txid}:${output.index} is not a known ${contract.name} pool contract and was left out`);
        }
      }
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
}
