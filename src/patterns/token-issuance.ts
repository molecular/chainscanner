import { binToHex, decodeAuthenticationInstructions } from '@bitauth/libauth';
import type { Pattern, TxOutput } from '../types.ts';
import { addresses } from './transfers.ts';
import { bch, isoTime } from './util.ts';

/**
 * Code of the contract that holds a token's reserved supply (as created by token
 * tools such as CashTokens Studio). Its redeem script is the category of an
 * "authority" NFT followed by this code: the supply may be spent by whoever spends
 * that NFT as input 1 of the same transaction.
 */
export const SUPPLY_CODE = '51ce8851d0009d6300cdc0c7886851';

/** The authority category (hex, usual byte order) if the unlocking bytecode reveals a supply contract. */
export function supplyAuthority(unlockingBytecode: Uint8Array): string | undefined {
  const last = decodeAuthenticationInstructions(unlockingBytecode).at(-1);
  if (!last || !('data' in last)) return undefined;
  const redeem = binToHex(last.data as Uint8Array);
  // One push of 32 bytes, then the code. Scripts see a category in transaction byte order.
  if (redeem.length !== 2 + 64 + SUPPLY_CODE.length || !redeem.startsWith('20') || !redeem.endsWith(SUPPLY_CODE)) return undefined;
  return binToHex((last.data as Uint8Array).slice(1, 33).reverse());
}

const category = (output: TxOutput | undefined) => (output?.token ? binToHex(output.token.category) : undefined);

/**
 * Tokens taken out of a reserved supply by scanned wallets: the supply of a token sits
 * in a contract (SUPPLY_CODE) and a wallet that holds the token's authority NFT
 * issues tokens from it, or reduces it. One row per supply spent.
 *
 * `issued_token_amount` / `issued_nft_count` left the supply in this transaction; the
 * `wallet_` columns say how much of that went to scanned wallets, `other_addresses`
 * where the rest went. `burned_token_amount` was taken out of the supply and
 * destroyed. `supply_token_amount` is what the contract holds afterwards.
 *
 * Issuing from someone else's supply to a scanned wallet is a plain receive and not
 * listed here.
 */
export const tokenIssuance: Pattern = {
  name: 'token-issuance',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'token_category',
    'issued_token_amount',
    'issued_nft_count',
    'wallet_token_amount',
    'wallet_nft_count',
    'burned_token_amount',
    'supply_token_amount',
    'other_addresses',
    'bch_delta',
    'tx_fee_bch',
  ],
  match(ctx, chain) {
    const rows = [];
    for (const input of ctx.inputs) {
      const supply = input.prevout;
      const authority = supplyAuthority(ctx.tx.inputs[input.index]!.unlockingBytecode);
      const token = category(supply);
      if (authority === undefined || !supply || token === undefined) continue;
      // The contract wants the authority NFT at input 1; only a wallet that holds it is the issuer.
      const key = ctx.inputs[1]?.prevout;
      if (!key?.owner || category(key) !== authority) continue;
      const of = (output: TxOutput | undefined) => category(output) === token;
      if (ctx.inputs.some((other) => other.index !== input.index && of(other.prevout))) {
        chain.warn(`${ctx.txid} spends the supply of token ${token} together with other tokens of it; left out`);
        continue;
      }
      const locking = binToHex(supply.lockingBytecode);
      const kept = ctx.outputs.filter((output) => of(output) && binToHex(output.lockingBytecode) === locking);
      const issued = ctx.outputs.filter((output) => of(output) && binToHex(output.lockingBytecode) !== locking && output.lockingBytecode[0] !== 0x6a);
      const sum = (list: TxOutput[]) => list.reduce((total, output) => total + output.token!.amount, 0n);
      const nfts = (list: TxOutput[]) => list.filter((output) => output.token!.nft).length;
      const own = issued.filter((output) => output.owner);
      rows.push({
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        token_category: token,
        issued_token_amount: sum(issued),
        issued_nft_count: nfts(issued),
        wallet_token_amount: sum(own),
        wallet_nft_count: nfts(own),
        burned_token_amount: supply.token!.amount - sum(kept) - sum(issued),
        supply_token_amount: sum(kept),
        other_addresses: addresses(issued),
        bch_delta: bch(ctx.walletDelta.satoshis),
        tx_fee_bch: bch(ctx.fee),
      });
    }
    return rows;
  },
};
