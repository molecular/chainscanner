import { binToHex } from '@bitauth/libauth';
import { parsePoolSpend, poolLockingBytecode, summonedOwner } from '../cauldron.ts';
import { cashAddress } from '../derive.ts';
import type { ChainAccess, Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

interface PoolOrigin {
  /** Transaction and output that first created the pool; undefined if the trail could not be followed. */
  txid?: string;
  vout?: number;
  /** Number of trades between creation and the output we started from. */
  trades: number;
}

/**
 * Follow a pool output back to the transaction that created it. Every trade spends
 * the pool and recreates it at the output with the same index as the input, so the
 * trail is: output n of a trade <- input n of that trade <- output of the previous one.
 */
async function findCreation(txid: string, vout: number, ownerPkh: string, chain: ChainAccess): Promise<PoolOrigin> {
  for (let trades = 0; ; trades++) {
    const tx = await chain.transaction(txid);
    const input = tx.inputs[vout];
    const spend = input && parsePoolSpend(input.unlockingBytecode);
    if (!input || spend?.kind !== 'trade' || spend.ownerPkh !== ownerPkh) {
      // Not a trade of this pool, so this is where the pool output first appeared.
      if (summonedOwner(tx.outputs) === ownerPkh) return { txid, vout, trades };
      chain.warn(`pool trail ends at ${txid}:${vout}, which is not a pool creation`);
      return { trades };
    }
    txid = binToHex(input.outpointTransactionHash);
    vout = input.outpointIndex;
  }
}

/**
 * Cauldron pool withdrawal: an input spends a pool through the owner branch of the
 * contract (signature + public key), which always takes the whole pool. One row per
 * withdrawn pool; `creation_txid`/`creation_vout` match `txid`/`pool_vout` in
 * cauldron-pool-creations.csv.
 */
export const cauldronPoolWithdrawals: Pattern = {
  name: 'cauldron-pool-withdrawals',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'input_index',
    'pool_address',
    'owner_pkh',
    'bch',
    'token_category',
    'token_amount',
    'creation_txid',
    'creation_vout',
    'trades_since_creation',
    'tx_fee_bch',
    'pools_in_tx',
  ],
  async match(ctx, chain) {
    const withdrawals = ctx.inputs.flatMap((input) => {
      const spend = parsePoolSpend(ctx.tx.inputs[input.index]!.unlockingBytecode);
      if (spend?.kind !== 'withdrawal' || !input.prevout) return [];
      // The revealed script must be the one the spent output is locked to.
      const expected = binToHex(poolLockingBytecode(spend.ownerPkh));
      if (binToHex(input.prevout.lockingBytecode) !== expected) return [];
      return [{ input, prevout: input.prevout, ownerPkh: spend.ownerPkh }];
    });
    const rows = [];
    for (const { input, prevout, ownerPkh } of withdrawals) {
      const origin = await findCreation(input.outpointTxid, input.outpointIndex, ownerPkh, chain);
      rows.push({
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        input_index: input.index,
        pool_address: cashAddress(prevout.lockingBytecode),
        owner_pkh: ownerPkh,
        bch: bch(prevout.valueSatoshis),
        token_category: prevout.token ? binToHex(prevout.token.category) : null,
        token_amount: prevout.token ? prevout.token.amount : null,
        creation_txid: origin.txid ?? null,
        creation_vout: origin.vout ?? null,
        trades_since_creation: origin.trades,
        tx_fee_bch: bch(ctx.fee),
        pools_in_tx: withdrawals.length,
      });
    }
    return rows;
  },
};
