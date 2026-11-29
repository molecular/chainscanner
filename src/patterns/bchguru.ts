import { binToHex } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import { isPot, offerId, position } from '../protocols/bchguru.ts';
import { createdCategories } from './transfers.ts';
import { cashAddress } from '../derive.ts';
import type { ChainAccess, Pattern, Row, TxOutput } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** Addresses with more history than this are shared by many bets and not worth reading through. */
const MAX_HISTORY = 2000;
/** No offer is matched in anywhere near this many parts. */
const MAX_PARTS = 1000;

type Tx = Pick<TransactionBCH, 'inputs' | 'outputs'>;

/** Where a position was paid out; stored in the cache, so plain JSON. */
interface Payout {
  txid: string;
  /** Tokens paid to the position's payout script, as a decimal string. */
  tokens: string;
}

const paidTo = (tx: Pick<TransactionBCH, 'outputs'>, locking: string, category: string): bigint =>
  tx.outputs.reduce(
    (sum, output) => (output.token && binToHex(output.lockingBytecode) === locking && binToHex(output.token.category) === category ? sum + output.token.amount : sum),
    0n,
  );

/** The transaction among `history` that spends `txid:vout`. */
async function spender(txid: string, vout: number, history: readonly string[], chain: ChainAccess): Promise<{ txid: string; tx: Tx } | undefined> {
  for (const candidate of history) {
    if (candidate === txid) continue;
    const tx = await chain.transaction(candidate);
    if (tx.inputs.some((spent) => binToHex(spent.outpointTransactionHash) === txid && spent.outpointIndex === vout)) return { txid: candidate, tx };
  }
  return undefined;
}

/** What a match transaction did with offer `id`, if it gave that offer a position. */
function matchOf(tx: Tx, id: string) {
  const vout = tx.outputs.findIndex((output) => position(output)?.offerId === id);
  if (vout < 0) return undefined;
  const held = position(tx.outputs[vout])!;
  // The pot holds the token that was on offer: the only token in the transaction besides the offers' NFTs.
  const pot = tx.outputs.find((output) => isPot(output));
  if (!pot) return undefined;
  const category = binToHex(pot.token!.category);
  return {
    vout,
    stake: held.stake,
    payoutLocking: held.payoutLocking,
    category,
    pot: pot.token!.amount,
    returned: paidTo(tx, held.payoutLocking, category),
    address: cashAddress(tx.outputs[vout]!.lockingBytecode),
    /** Every position of the match; they are all paid out by one transaction. */
    positions: tx.outputs.flatMap((output, index) => (position(output) ? [index] : [])),
  };
}

/**
 * The payout of the match in `txid`, if it has happened: what it paid to `locking`.
 * Found through the history of a position's address. Some position addresses are
 * shared by all bets; the others belong to one event and are short enough to read.
 */
async function findPayout(txid: string, tx: Tx, positions: readonly number[], locking: string, category: string, chain: ChainAccess): Promise<Payout | undefined> {
  for (const vout of positions) {
    const history = await chain.addressHistory(cashAddress(tx.outputs[vout]!.lockingBytecode));
    if (history.length > MAX_HISTORY) continue;
    await chain.prefetch(history);
    const spent = await spender(txid, vout, history, chain);
    return spent ? { txid: spent.txid, tokens: paidTo(spent.tx, locking, category).toString() } : undefined;
  }
  return undefined;
}

/**
 * Matches of the offer created at `txid:vout` that left part of it on offer and paid
 * nothing back. Those transactions do not involve the maker's wallet, so they are
 * found by following the offer from its creation.
 */
async function quietMatches(txid: string, vout: number, id: string, tx: Tx, chain: ChainAccess): Promise<{ txid: string; tx: Tx }[]> {
  const found: { txid: string; tx: Tx }[] = [];
  const history = await chain.addressHistory(cashAddress(tx.outputs[vout]!.lockingBytecode));
  if (history.length > MAX_HISTORY) return found;
  for (let part = 0; part < MAX_PARTS; part++) {
    const next = await spender(txid, vout, history, chain);
    if (!next) break;
    const matched = matchOf(next.tx, id);
    if (matched && matched.returned === 0n && !next.tx.outputs.some((output) => binToHex(output.lockingBytecode) === matched.payoutLocking)) found.push(next);
    // What is left stays on offer in the same transaction.
    const rest = next.tx.outputs.findIndex((output, index) => offerId(output, next.tx.outputs[index + 1]) === id);
    if (rest < 0) break;
    [txid, vout] = [next.txid, rest];
  }
  return found;
}

/**
 * BCH Guru event predictions of the scanned wallets (see ../protocols/bchguru.ts). `offer_id`
 * (the token category created for the offer) links the rows of one bet:
 *  - `offer`: a wallet puts `token_amount` on offer. Nothing is at stake yet.
 *  - `refund`: `token_amount` of an offer comes back unmatched.
 *  - `match`: the offer is matched, in full or in part. `token_amount` is the wallet's
 *    stake, `pot_token_amount` the pot of both sides, `returned_token_amount` what came
 *    back in this transaction because it was not matched. Once the bet is decided,
 *    `payout_txid`, `payout_token_amount` and `payout_timestamp` say what the wallet got
 *    out of the pot and when: nothing if it lost. A match that leaves the rest on offer does not involve the
 *    wallet; such rows come from following the offer and have no fee.
 *  - `payout`: the transaction that pays a wallet its winnings (`token_amount`). A lost
 *    bet has no such row, since that payout does not involve the wallet; see the
 *    `match` row.
 *
 * `bch_delta` is the wallets' BCH balance change in the whole transaction; offers
 * carry a little BCH that comes back with the match or refund.
 */
export const bchGuru: Pattern = {
  name: 'bchguru',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'offer_id',
    'token_category',
    'token_amount',
    'returned_token_amount',
    'pot_token_amount',
    'position_address',
    'payout_txid',
    'payout_token_amount',
    'payout_timestamp',
    'bch_delta',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    const rows: Row[] = [];
    const paidByWallets = ctx.inputs.some((input) => input.prevout?.owner);
    const row = (event: string, id: string, category: string, amount: bigint, fields: Partial<Row> = {}): Row => ({
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: ctx.wallets.join('+'),
      event,
      offer_id: id,
      token_category: category,
      token_amount: amount,
      returned_token_amount: null,
      pot_token_amount: null,
      position_address: null,
      payout_txid: null,
      payout_token_amount: null,
      payout_timestamp: null,
      bch_delta: bch(ctx.walletDelta.satoshis),
      tx_fee_bch: paidByWallets ? bch(ctx.fee) : null,
      ...fields,
    });
    const ownsLocking = (locking: string) => ctx.outputs.some((output) => output.owner && binToHex(output.lockingBytecode) === locking);
    const pots = (outputs: (TxOutput | undefined)[]) => outputs.filter((output): output is TxOutput => isPot(output));

    const matchRow = async (id: string, txid: string, tx: Tx, matched: NonNullable<ReturnType<typeof matchOf>>, fields: Partial<Row>): Promise<Row> => {
      const payout = await chain.memo<Payout>(`bchguru-payout.${txid}-${matched.vout}`, () =>
        findPayout(txid, tx, matched.positions, matched.payoutLocking, matched.category, chain),
      );
      return {
        ...row('match', id, matched.category, matched.stake),
        returned_token_amount: matched.returned,
        pot_token_amount: matched.pot,
        position_address: matched.address,
        payout_txid: payout?.txid ?? null,
        payout_token_amount: payout ? BigInt(payout.tokens) : null,
        // When the bet was decided; the only date a lost bet has, since its payout pays the wallet nothing.
        payout_timestamp: payout ? isoTime((await chain.block(payout.txid))?.timestamp ?? null) : null,
        ...fields,
      };
    };

    // Offer: a wallet creates the offer's category and locks tokens next to it.
    if (paidByWallets) {
      const created = createdCategories(ctx);
      for (const output of ctx.outputs) {
        const sidecar = ctx.outputs[output.index + 1];
        const id = offerId(output, sidecar);
        if (id === undefined || !created.has(id)) continue;
        rows.push(row('offer', id, binToHex(sidecar!.token!.category), sidecar!.token!.amount));
        for (const quiet of await quietMatches(ctx.txid, output.index, id, ctx.tx, chain)) {
          const block = await chain.block(quiet.txid);
          rows.push(
            await matchRow(id, quiet.txid, quiet.tx, matchOf(quiet.tx, id)!, {
              txid: quiet.txid,
              height: block?.height ?? null,
              timestamp: isoTime(block?.timestamp ?? null),
              bch_delta: bch(0n),
              tx_fee_bch: null,
            }),
          );
        }
      }
    }

    // Offers spent: matched (a position comes out) or refunded.
    for (const input of ctx.inputs) {
      const sidecar = ctx.inputs[input.index + 1]?.prevout;
      const id = offerId(input.prevout, sidecar);
      if (id === undefined || !sidecar) continue;
      const category = binToHex(sidecar.token!.category);
      const matched = matchOf(ctx.tx, id);
      if (!matched) {
        // Whatever was on offer goes back to whoever made it; a row if that is a scanned wallet.
        const back = ctx.outputs.filter((output) => output.owner && output.token && binToHex(output.token.category) === category);
        const stillOnOffer = ctx.outputs.some((output) => offerId(output, ctx.outputs[output.index + 1]) === id);
        if (back.length > 0 && !stillOnOffer && pots(ctx.outputs).length === 0) {
          rows.push(row('refund', id, category, back.reduce((sum, output) => sum + output.token!.amount, 0n)));
        }
        continue;
      }
      // Matches that pay nothing to the maker's address are reported with the offer, see quietMatches.
      if (ownsLocking(matched.payoutLocking)) rows.push(await matchRow(id, ctx.txid, ctx.tx, matched, {}));
    }

    // Payout: positions and their pot are spent, and a wallet is paid.
    const pot = pots(ctx.inputs.map((input) => input.prevout))[0];
    if (pot) {
      const category = binToHex(pot.token!.category);
      for (const input of ctx.inputs) {
        const held = position(input.prevout);
        if (!held || !ownsLocking(held.payoutLocking)) continue;
        const won = paidTo(ctx.tx, held.payoutLocking, category);
        if (won > 0n) {
          rows.push(row('payout', held.offerId, category, won, { pot_token_amount: pot.token!.amount, position_address: cashAddress(input.prevout!.lockingBytecode) }));
        }
      }
    }
    return rows;
  },
};
