import { binToHex } from '@bitauth/libauth';
import type { TxContext, TxOutput } from '../types.ts';

/** Unix seconds as ISO-8601 UTC, or null. */
export const isoTime = (timestamp: number | null): string | null =>
  timestamp === null ? null : new Date(timestamp * 1000).toISOString();

/** Satoshis as a BCH amount with 8 decimals, e.g. 123456789n -> "1.23456789". Exact, no floats. */
export function bch(satoshis: bigint | null): string | null {
  if (satoshis === null) return null;
  const abs = satoshis < 0n ? -satoshis : satoshis;
  const text = `${abs / 100000000n}.${String(abs % 100000000n).padStart(8, '0')}`;
  return satoshis < 0n ? `-${text}` : text;
}

/** What one wallet gained or lost in a transaction. */
export interface WalletChange {
  wallet: string;
  /** True if the wallet owns an input, i.e. helped pay for the transaction. */
  funded: boolean;
  satoshis: bigint;
  /** By token category (hex): fungible amount and number of NFTs. */
  tokens: Map<string, { amount: bigint; nfts: number }>;
}

/** One entry per scanned wallet with an input or output in the transaction, sorted by wallet name. */
export function walletChanges(ctx: TxContext): WalletChange[] {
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
