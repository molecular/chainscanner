import { spendsIssuanceFund } from '../protocols/olando.ts';
import { parsePoolSpend } from '../protocols/pools.ts';
import type { PoolContract } from '../protocols/pools.ts';
import type { Pattern } from '../types.ts';
import { bch, isoTime } from './util.ts';

/**
 * Swap against liquidity pools: the wallet trades with one or more pools of the given
 * exchanges. Every input is either the wallet's own or a pool being traded with.
 *
 * A purchase through Olando's issuance fund (see ../protocols/olando.ts) is a swap too: the fund
 * is one more input, and `dex` names it (`cauldron+olando`). The wallet then gets
 * 95 % of the tokens that came out of the pools.
 *
 * One row per token whose balance in the wallet changed (`token_amount`, signed, base
 * units); a transaction that only moves BCH through pools, e.g. arbitrage between
 * them, has one row without token. `bch_delta` (the wallet's BCH balance change, fee
 * included), `tx_fee_bch`, `pools` and `tokens_in_tx` describe the whole transaction
 * and repeat on each of its rows.
 */
export function swaps(contracts: readonly PoolContract[]): Pattern {
  return {
    name: 'swaps',
    columns: [
      'txid',
      'height',
      'timestamp',
      'wallet_name',
      'dex',
      'bch_delta',
      'token_category',
      'token_amount',
      'tokens_in_tx',
      'pools',
      'tx_fee_bch',
    ],
    match(ctx) {
      const traded: string[] = [];
      let own = 0;
      let throughFund = false;
      for (const input of ctx.inputs) {
        if (input.prevout?.owner) {
          own++;
          continue;
        }
        const unlocking = ctx.tx.inputs[input.index]!.unlockingBytecode;
        // The fund's contract insists on being input 0 and on pool trades after it.
        if (input.index === 0 && spendsIssuanceFund(unlocking)) {
          throughFund = true;
          continue;
        }
        const contract = contracts.find((candidate) => parsePoolSpend(candidate, unlocking)?.kind === 'trade');
        // Anything else among the inputs makes this more than a swap.
        if (!contract) return [];
        traded.push(contract.name);
      }
      if (own === 0 || traded.length === 0) return [];
      const tokens = [...ctx.walletDelta.tokens].filter(([, amount]) => amount !== 0n).sort(([a], [b]) => a.localeCompare(b));
      const row = (category: string | null, amount: bigint | null) => ({
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        dex: [...contracts.map((contract) => contract.name).filter((name) => traded.includes(name)), ...(throughFund ? ['olando'] : [])].join('+'),
        bch_delta: bch(ctx.walletDelta.satoshis),
        token_category: category,
        token_amount: amount,
        tokens_in_tx: tokens.length,
        pools: traded.length,
        tx_fee_bch: bch(ctx.fee),
      });
      return tokens.length === 0 ? [row(null, null)] : tokens.map(([category, amount]) => row(category, amount));
    },
  };
}
