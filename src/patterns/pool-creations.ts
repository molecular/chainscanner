import { binToHex } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import { announcedOwner, poolLockingBytecode } from '../protocols/pools.ts';
import type { PoolContract } from '../protocols/pools.ts';
import type { ChainAccess, Pattern, TxContext } from '../types.ts';
import { bch, isoTime } from './util.ts';

const isP2sh32 = (lockingBytecode: Uint8Array) =>
  lockingBytecode.length === 35 && lockingBytecode[0] === 0xaa && lockingBytecode[1] === 0x20 && lockingBytecode[34] === 0x87;

/**
 * Pool creation on one of the given exchanges: carries an `OP_RETURN <marker> <owner pkh>`
 * output and one or more token outputs to a pool contract of that owner. One row per pool.
 */
export function poolCreations(contracts: readonly PoolContract[]): Pattern {
  return {
    name: 'pool-creations',
    columns: [
      'dex',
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
      const announced = contracts.filter((contract) => announcedOwner(contract, ctx.outputs) !== undefined);
      const rows = announced
        .flatMap((contract) => creations(contract, ctx, chain))
        .sort((a, b) => a.pool_vout - b.pool_vout);
      // Tokens sent to some other script next to a marker: likely a pool variant not known here.
      const known = new Set(rows.map((row) => row.pool_vout));
      for (const output of announced.length > 0 ? ctx.outputs : []) {
        if (output.token && isP2sh32(output.lockingBytecode) && !known.has(output.index)) {
          chain.warn(`${ctx.txid}:${output.index} is not a known pool contract and was left out`);
        }
      }
      return rows.map((row) => ({ ...row, pools_in_tx: rows.length }));
    },
  };
}

/** The pools of one exchange that the transaction creates, without `pools_in_tx`. */
function creations(contract: PoolContract, ctx: TxContext, chain: ChainAccess) {
  const ownerPkh = announcedOwner(contract, ctx.outputs);
  if (ownerPkh === undefined) return [];
  const poolBytecodes = new Set(contract.scripts(ownerPkh).map((script) => binToHex(poolLockingBytecode(script))));
  const pools = ctx.outputs.filter((output) => output.token && poolBytecodes.has(binToHex(output.lockingBytecode)));
  if (pools.length === 0) {
    chain.warn(`${ctx.txid} has a ${contract.marker} marker but no output to a pool contract of the owner`);
  }
  return pools.map((pool) => ({
    dex: contract.name,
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
  }));
}
