import { cashAddressToLockingBytecode, lockingBytecodeToBase58Address, lockingBytecodeToCashAddress } from '@bitauth/libauth';
import type { Owner, Pattern } from '../types.ts';

/** The address in the form used before CashAddress (base58, as Bitcoin writes it). */
export function legacyAddress(address: string): string {
  const decoded = cashAddressToLockingBytecode(address);
  if (typeof decoded === 'string') throw new Error(decoded);
  const result = lockingBytecodeToBase58Address(decoded.bytecode, 'mainnet');
  // The library hands back the script's contents instead of an address when the script has no legacy form.
  if (typeof result !== 'string') throw new Error(`no legacy form for address ${address}`);
  return result;
}

/** The token-aware form of the address (starts with z), which wallets ask for when receiving CashTokens. */
export function tokenAddress(address: string): string {
  const decoded = cashAddressToLockingBytecode(address);
  if (typeof decoded === 'string') throw new Error(decoded);
  const result = lockingBytecodeToCashAddress({ bytecode: decoded.bytecode, prefix: 'bitcoincash', tokenSupport: true });
  if (typeof result === 'string') throw new Error(result);
  return result.address;
}

/**
 * Every address of the scanned wallets that a confirmed transaction pays to or spends
 * from, once: where it sits in its wallet (`chain` 0 receiving, 1 change; `index`) and
 * the address in its three forms: `address` (CashAddress), `token_address` (the
 * token-aware CashAddress) and `legacy_address` (base58), which wallet software of the
 * Bitcoin era, and some of today's, shows and stores.
 *
 * Side information like block-order: the rows account for nothing. They are produced
 * at the end of the scan, sorted by wallet, chain and index.
 */
export function createWalletAddresses(): Pattern {
  const used = new Map<string, Owner>();
  return {
    name: 'wallet-addresses',
    observer: true,
    columns: ['wallet_name', 'chain', 'index', 'address', 'token_address', 'legacy_address'],
    match(ctx) {
      if (ctx.height === null) return [];
      for (const owner of [...ctx.inputs.map((input) => input.prevout?.owner), ...ctx.outputs.map((output) => output.owner)]) {
        if (owner) used.set(owner.address, owner);
      }
      return [];
    },
    finish() {
      return [...used.values()]
        .sort((a, b) => (a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : a.chain - b.chain || a.index - b.index))
        .map((owner) => ({
          wallet_name: owner.wallet,
          chain: owner.chain,
          index: owner.index,
          address: owner.address,
          token_address: tokenAddress(owner.address),
          legacy_address: legacyAddress(owner.address),
        }));
    },
  };
}

export const walletAddresses: Pattern = createWalletAddresses();
