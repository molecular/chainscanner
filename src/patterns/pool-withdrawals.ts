import { binToHex } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import { announcedOwner, parsePoolSpend, poolLockingBytecode } from '../protocols/pools.ts';
import type { PoolContract, PoolSpend } from '../protocols/pools.ts';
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
 * A trail this long is worth downloading in bulk: asking the server for one trade
 * after the other takes minutes for a pool with thousands of trades.
 */
const PREFETCH_AFTER_TRADES = 50;

/**
 * Follow a pool output back to the transaction that created it. Every trade spends
 * the pool and recreates it at the output with the same index as the input, so the
 * trail is: output n of a trade <- input n of that trade <- output of the previous one.
 */
async function findCreation(
  contract: PoolContract,
  txid: string,
  vout: number,
  pool: PoolSpend,
  poolAddress: string,
  chain: ChainAccess,
): Promise<PoolOrigin> {
  for (let trades = 0; ; trades++) {
    // Every transaction on the trail pays to the pool address, so its history has them all.
    if (trades === PREFETCH_AFTER_TRADES) await chain.prefetch(await chain.addressHistory(poolAddress));
    const tx = await chain.transaction(txid);
    const input = tx.inputs[vout];
    const spend = input && parsePoolSpend(contract, input.unlockingBytecode);
    if (!input || spend?.kind !== 'trade' || spend.script !== pool.script) {
      // Not a trade of this pool, so this is where the pool output first appeared.
      if (announcedOwner(contract, tx.outputs) === pool.ownerPkh) return { txid, vout, trades };
      chain.warn(`${contract.name} pool trail ends at ${txid}:${vout}, which is not a pool creation`);
      return { trades };
    }
    txid = binToHex(input.outpointTransactionHash);
    vout = input.outpointIndex;
  }
}

/**
 * Pool withdrawal on one of the given exchanges: an input spends a pool through the
 * owner branch of the contract (signature + public key), which always takes the whole
 * pool. One row per withdrawn pool; `creation_txid`/`creation_vout` match
 * `txid`/`pool_vout` in pool-creations.csv.
 */
export function poolWithdrawals(contracts: readonly PoolContract[]): Pattern {
  return {
    name: 'pool-withdrawals',
    columns: [
      'dex',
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
      const withdrawals = ctx.inputs.flatMap((input) =>
        contracts.flatMap((contract) => {
          const spend = parsePoolSpend(contract, ctx.tx.inputs[input.index]!.unlockingBytecode);
          if (spend?.kind !== 'withdrawal' || !input.prevout) return [];
          // The revealed script must be the one the spent output is locked to.
          const expected = binToHex(poolLockingBytecode(spend.script));
          if (binToHex(input.prevout.lockingBytecode) !== expected) return [];
          return [{ contract, input, prevout: input.prevout, spend }];
        }),
      );
      const rows = [];
      for (const { contract, input, prevout, spend } of withdrawals) {
        const poolAddress = cashAddress(prevout.lockingBytecode);
        // Where an output came from follows from its txid alone, so a trail that was
        // followed to a creation once is stored and never walked again.
        let walked: PoolOrigin | undefined;
        const key = `${contract.name}-pool-origin.${input.outpointTxid}-${input.outpointIndex}`;
        const stored = await chain.memo<PoolOrigin>(key, async () => {
          walked = await findCreation(contract, input.outpointTxid, input.outpointIndex, spend, poolAddress, chain);
          return walked.txid === undefined ? undefined : walked;
        });
        const origin: PoolOrigin = stored ?? walked ?? { trades: 0 };
        rows.push({
          dex: contract.name,
          txid: ctx.txid,
          height: ctx.height,
          timestamp: isoTime(ctx.timestamp),
          wallet_name: ctx.wallets.join('+'),
          input_index: input.index,
          pool_address: poolAddress,
          owner_pkh: spend.ownerPkh,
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
}
