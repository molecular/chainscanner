import type { Pattern, TxContext } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** What every player pays towards the fee, in satoshis. */
const PLAYER_FEE = 270n;
const MIN_PLAYERS = 3;

const isP2pkh = (lockingBytecode: Uint8Array) =>
  lockingBytecode.length === 25 && lockingBytecode[0] === 0x76 && lockingBytecode[1] === 0xa9 && lockingBytecode[24] === 0xac;

/**
 * The amount each player gets back shuffled, if the transaction has the shape of a
 * CashShuffle: every player brings one coin; each gets the same amount back at a fresh
 * address, namely the smallest coin minus the player's fee, and the rest of their coin
 * as change (left out when nothing remains or it is too small to pay out). The
 * transaction itself carries no marker, so the shape is checked strictly.
 */
export function shuffledAmount(ctx: TxContext): bigint | null {
  const players = ctx.inputs.length;
  if (players < MIN_PLAYERS || ctx.outputs.length < players || ctx.outputs.length > 2 * players - 1) return null;
  const coins = ctx.inputs.map((input) => input.prevout);
  if (coins.some((coin) => !coin || coin.token || !isP2pkh(coin.lockingBytecode))) return null;
  if (ctx.outputs.some((output) => output.token || !isP2pkh(output.lockingBytecode))) return null;
  const values = coins.map((coin) => coin!.valueSatoshis);
  const amount = values.reduce((least, value) => (value < least ? value : least)) - PLAYER_FEE;
  // Take the shuffled coins away; what is left has to be change of players, each used once.
  const change = values.map((value) => value - amount - PLAYER_FEE);
  let shuffled = 0;
  for (const output of ctx.outputs) {
    if (output.valueSatoshis === amount && shuffled < players) {
      shuffled++;
      continue;
    }
    const at = change.indexOf(output.valueSatoshis);
    if (at === -1) return null;
    change.splice(at, 1);
  }
  return shuffled === players ? amount : null;
}

/**
 * CashShuffle transactions of the scanned wallets, one row per transaction: several
 * people each put in one coin and get the same amount back at a fresh address, so that
 * inputs and outputs can no longer be linked. For the wallet it is a transfer to itself.
 *
 * `players` is the number of coins shuffled and `shuffled_bch` what each got back.
 * `wallet_inputs` coins worth `bch_in` went in and `wallet_outputs` coins worth `bch_out`
 * came back (shuffled coins and change); `bch_delta` is the difference, the wallet's
 * share of the fee. `tx_fee_bch` is the fee of the whole transaction.
 */
export const cashShuffle: Pattern = {
  name: 'cashshuffle',
  // Recognised by shape alone: patterns that recognise a contract come first.
  tier: 1,
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'players', 'shuffled_bch', 'wallet_inputs', 'wallet_outputs', 'bch_in', 'bch_out', 'bch_delta', 'tx_fee_bch'],
  match(ctx) {
    const spent = ctx.inputs.flatMap((input) => (input.prevout?.owner ? [input.prevout] : []));
    if (spent.length === 0) return [];
    const amount = shuffledAmount(ctx);
    if (amount === null) return [];
    const received = ctx.outputs.filter((output) => output.owner);
    const sum = (outputs: { valueSatoshis: bigint }[]) => outputs.reduce((total, output) => total + output.valueSatoshis, 0n);
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        players: ctx.inputs.length,
        shuffled_bch: bch(amount),
        wallet_inputs: spent.length,
        wallet_outputs: received.length,
        bch_in: bch(sum(spent)),
        bch_out: bch(sum(received)),
        bch_delta: bch(ctx.walletDelta.satoshis),
        tx_fee_bch: bch(ctx.fee),
      },
    ];
  },
};
