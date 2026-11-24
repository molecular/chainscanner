import { binToHex, decodeAuthenticationInstructions } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import { cauldron, guanaco, parsePoolSpend } from '../protocols/pools.ts';
import type { Pattern, Row, TxContext, TxOutput } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** What one wallet gained or lost in a transaction. */
interface WalletChange {
  wallet: string;
  /** True if the wallet owns an input, i.e. helped pay for the transaction. */
  funded: boolean;
  satoshis: bigint;
  /** By token category (hex): fungible amount and number of NFTs. */
  tokens: Map<string, { amount: bigint; nfts: number }>;
}

function walletChanges(ctx: TxContext): WalletChange[] {
  const changes = new Map<string, WalletChange>();
  const apply = (output: TxOutput | undefined, sign: 1 | -1) => {
    if (!output?.owner) return;
    const name = output.owner.wallet;
    const change = changes.get(name) ?? { wallet: name, funded: false, satoshis: 0n, tokens: new Map() };
    changes.set(name, change);
    if (sign === -1) change.funded = true;
    change.satoshis += BigInt(sign) * output.valueSatoshis;
    if (output.token) {
      const category = binToHex(output.token.category);
      const token = change.tokens.get(category) ?? { amount: 0n, nfts: 0 };
      token.amount += BigInt(sign) * output.token.amount;
      if (output.token.nft) token.nfts += sign;
      change.tokens.set(category, token);
    }
  };
  for (const input of ctx.inputs) apply(input.prevout, -1);
  for (const output of ctx.outputs) apply(output, 1);
  return [...changes.values()].sort((a, b) => a.wallet.localeCompare(b.wallet));
}

/**
 * Token categories created by the transaction. A category is the txid of an output
 * with index 0 that the creating transaction spends, so a category among the outputs
 * that matches such an input is new.
 */
export function createdCategories(ctx: TxContext): Set<string> {
  const candidates = new Set(ctx.inputs.filter((input) => input.outpointIndex === 0).map((input) => input.outpointTxid));
  return new Set(ctx.outputs.flatMap((output) => (output.token ? [binToHex(output.token.category)] : [])).filter((c) => candidates.has(c)));
}

/**
 * True if existing tokens are created or destroyed: more or fewer come out of the
 * transaction than went in, leaving aside categories that are new in it.
 */
function tokenImbalance(ctx: TxContext): boolean {
  const created = createdCategories(ctx);
  const totals = new Map<string, { amount: bigint; nfts: number }>();
  const apply = (output: TxOutput | undefined, sign: 1 | -1) => {
    if (!output?.token) return;
    const category = binToHex(output.token.category);
    const total = totals.get(category) ?? { amount: 0n, nfts: 0 };
    total.amount += BigInt(sign) * output.token.amount;
    if (output.token.nft) total.nfts += sign;
    totals.set(category, total);
  };
  for (const input of ctx.inputs) apply(input.prevout, -1);
  // Tokens sent to an OP_RETURN output are destroyed, so they do not count as an output.
  for (const output of ctx.outputs) if (output.lockingBytecode[0] !== 0x6a) apply(output, 1);
  return [...totals].some(([category, total]) => !created.has(category) && (total.amount !== 0n || total.nfts !== 0));
}

/**
 * Why a transaction is not a plain transfer, or undefined if it is one. A plain
 * transfer is either paid for entirely by scanned wallets, with no existing tokens
 * created or destroyed, or not paid for by them at all (they only receive). Creating
 * a new token category is fine; token-genesis reports it.
 */
export function notPlain(ctx: TxContext): string | undefined {
  const own = ctx.inputs.filter((input) => input.prevout?.owner).length;
  if (own === 0) return ctx.outputs.some((output) => output.owner) ? undefined : 'nothing belongs to a scanned wallet';
  if (own < ctx.inputs.length) {
    const spends = ctx.tx.inputs.flatMap((input) => [cauldron, guanaco].flatMap((contract) => {
      const spend = parsePoolSpend(contract, input.unlockingBytecode);
      return spend ? [`${contract.name} pool ${spend.kind}`] : [];
    }));
    const hint = spends.length > 0 ? ` (${[...new Set(spends)].join(', ')})` : '';
    return `inputs from the wallet and from others${hint}`;
  }
  return tokenImbalance(ctx) ? 'tokens created or destroyed' : undefined;
}

const MAX_ADDRESSES = 10;

export function addresses(outputs: (TxOutput | undefined)[]): string {
  const found = new Set<string>();
  for (const output of outputs) {
    if (!output || output.owner || output.lockingBytecode[0] === 0x6a) continue;
    try {
      found.add(cashAddress(output.lockingBytecode));
    } catch {
      // Not a standard address; nothing to show.
    }
  }
  const list = [...found];
  return list.length > MAX_ADDRESSES ? `${list.slice(0, MAX_ADDRESSES).join(' ')} +${list.length - MAX_ADDRESSES}` : list.join(' ');
}

/** The parts shared by the two transfer files, per wallet of a plain transfer. */
function plainTransfer(ctx: TxContext): { change: WalletChange; base: Row }[] {
  if (notPlain(ctx) !== undefined) return [];
  const changes = walletChanges(ctx);
  const paidByWallets = changes.some((change) => change.funded);
  // Paid by scanned wallets and nothing goes to anyone else: moved between own addresses or wallets.
  const internal = paidByWallets && ctx.outputs.every((output) => output.owner || output.lockingBytecode[0] === 0x6a);
  const counterparties = paidByWallets ? addresses(ctx.outputs) : addresses(ctx.inputs.map((input) => input.prevout));
  return changes.map((change) => ({
    change,
    base: {
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: change.wallet,
      internal: internal ? 'true' : 'false',
      counterparty_addresses: counterparties,
    },
  }));
}

const direction = (delta: bigint | number) => (delta < 0 ? 'send' : 'receive');

/** `row` with its keys in column order. */
const inOrder = (columns: readonly string[], row: Row): Row => Object.fromEntries(columns.map((column) => [column, row[column] ?? null]));

/**
 * BCH sent or received in a plain transfer: a transaction that no other pattern
 * recognised and that is either paid for entirely by scanned wallets or only pays to
 * them. One row per wallet whose BCH balance changed.
 *
 * `bch_delta` is the change of the wallet's balance, fee included. `tx_fee_bch` is the
 * fee of the whole transaction, on the rows of the wallets that paid for it.
 * `internal` is true when nothing went to anyone else (own addresses or own wallets).
 * A token transfer also has a row here for the BCH that travels with the tokens.
 */
export const bchTransfers: Pattern = {
  name: 'bch-transfers',
  tier: 1,
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'direction', 'bch_delta', 'tx_fee_bch', 'internal', 'counterparty_addresses'],
  match(ctx) {
    return plainTransfer(ctx)
      .filter(({ change }) => change.satoshis !== 0n)
      .map(({ change, base }) =>
        inOrder(this.columns, {
          ...base,
          direction: direction(change.satoshis),
          bch_delta: bch(change.satoshis),
          tx_fee_bch: change.funded ? bch(ctx.fee) : null,
        }),
      );
  },
};

/**
 * CashTokens sent or received in a plain transfer (see bch-transfers). One row per
 * wallet and token category: `token_amount` is the change in fungible tokens (base
 * units), `nft_count` the change in the number of NFTs of that category.
 */
export const tokenTransfers: Pattern = {
  name: 'token-transfers',
  tier: 1,
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'direction',
    'token_category',
    'token_amount',
    'nft_count',
    'internal',
    'counterparty_addresses',
  ],
  match(ctx) {
    // Tokens the wallets created themselves were not received from anyone; token-genesis has them.
    const paidByWallets = ctx.inputs.some((input) => input.prevout?.owner);
    const created = paidByWallets ? createdCategories(ctx) : new Set<string>();
    return plainTransfer(ctx).flatMap(({ change, base }) =>
      [...change.tokens]
        .filter(([category, token]) => !created.has(category) && (token.amount !== 0n || token.nfts !== 0))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([category, token]) =>
          inOrder(this.columns, {
            ...base,
            direction: direction(token.amount !== 0n ? token.amount : token.nfts),
            token_category: category,
            token_amount: token.amount,
            nft_count: token.nfts,
          }),
        ),
    );
  },
};

const BCMR = '42434d52';

/** The first URI of a Bitcoin Cash Metadata Registry announcement (`OP_RETURN "BCMR" <hash> <uri>...`), if any. */
function bcmrUri(ctx: TxContext): string | null {
  for (const output of ctx.outputs) {
    if (output.lockingBytecode[0] !== 0x6a) continue;
    const pushes = decodeAuthenticationInstructions(output.lockingBytecode.subarray(1)).map((instruction) =>
      'data' in instruction ? instruction.data : new Uint8Array(),
    );
    if (pushes.length >= 3 && binToHex(pushes[0]!) === BCMR) return new TextDecoder().decode(pushes[2]!);
  }
  return null;
}

/**
 * Token category created by scanned wallets (a genesis transaction, paid for
 * entirely by them). One row per new category: `token_amount` and `nft_count` are
 * what was created, the `wallet_` columns what of it the scanned wallets hold
 * afterwards, `other_addresses` where the rest went. `bcmr_uri` is the metadata
 * location if the transaction announces one.
 *
 * The BCH side of the transaction is in bch-transfers, and other tokens it moves are
 * in token-transfers.
 */
export const tokenGenesis: Pattern = {
  name: 'token-genesis',
  tier: 1,
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'token_category',
    'token_amount',
    'nft_count',
    'wallet_token_amount',
    'wallet_nft_count',
    'other_addresses',
    'bcmr_uri',
  ],
  match(ctx) {
    if (notPlain(ctx) !== undefined || !ctx.inputs.some((input) => input.prevout?.owner)) return [];
    return [...createdCategories(ctx)].sort().map((category) => {
      const outputs = ctx.outputs.filter((output) => output.token && binToHex(output.token.category) === category);
      const own = outputs.filter((output) => output.owner);
      const sum = (list: TxOutput[]) => list.reduce((total, output) => total + output.token!.amount, 0n);
      const nfts = (list: TxOutput[]) => list.filter((output) => output.token!.nft).length;
      return {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        token_category: category,
        token_amount: sum(outputs),
        nft_count: nfts(outputs),
        wallet_token_amount: sum(own),
        wallet_nft_count: nfts(own),
        other_addresses: addresses(outputs),
        bcmr_uri: bcmrUri(ctx),
      };
    });
  },
};

/**
 * Transactions of the scanned wallets that no pattern accounts for, one row each,
 * with the reason they are not a plain transfer. `token_categories` lists the tokens
 * the wallets hold more or fewer of afterwards.
 */
export const unaccounted: Pattern = {
  name: 'unaccounted',
  tier: 2,
  onlyUnclaimed: true,
  columns: ['txid', 'height', 'timestamp', 'wallet_name', 'bch_delta', 'tx_fee_bch', 'token_categories', 'reason'],
  match(ctx) {
    const changes = walletChanges(ctx);
    const categories = new Set(
      changes.flatMap((change) => [...change.tokens].filter(([, token]) => token.amount !== 0n || token.nfts !== 0).map(([c]) => c)),
    );
    return [
      {
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        bch_delta: bch(ctx.walletDelta.satoshis),
        tx_fee_bch: bch(ctx.fee),
        token_categories: [...categories].sort().join(' '),
        reason: notPlain(ctx) ?? 'a plain transfer that changed no balance',
      },
    ];
  },
};
