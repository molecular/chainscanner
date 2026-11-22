import {
  decodeHdPublicKey,
  deriveHdPublicNodeChild,
  encodeLockingBytecodeP2pkh,
  hash160,
  lockingBytecodeToCashAddress,
} from '@bitauth/libauth';
import type { HdPublicNodeValid } from '@bitauth/libauth';
import type { XpubEntry } from './types.ts';

export interface DerivedAddress {
  chain: number;
  index: number;
  address: string;
  lockingBytecode: Uint8Array;
}

/** Derives the addresses of one wallet. */
export interface Deriver {
  /** Derivation chains to scan, each with its own gap limit. */
  chains: readonly number[];
  derive(chain: number, index: number): DerivedAddress;
}

export function cashAddress(lockingBytecode: Uint8Array): string {
  const result = lockingBytecodeToCashAddress({ bytecode: lockingBytecode, prefix: 'bitcoincash' });
  if (typeof result === 'string') throw new Error(result);
  return result.address;
}

/**
 * Electron Cash standard wallet: account-level xpub, receive addresses at 0/i and
 * change addresses at 1/i, all P2PKH.
 */
function electronCash(root: HdPublicNodeValid): Deriver {
  const chainNodes = new Map<number, HdPublicNodeValid>();
  return {
    chains: [0, 1],
    derive(chain, index) {
      let chainNode = chainNodes.get(chain);
      if (!chainNode) {
        chainNode = deriveHdPublicNodeChild(root, chain);
        chainNodes.set(chain, chainNode);
      }
      const { publicKey } = deriveHdPublicNodeChild(chainNode, index);
      const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(publicKey));
      return { chain, index, address: cashAddress(lockingBytecode), lockingBytecode };
    },
  };
}

const schemes: Record<string, (root: HdPublicNodeValid) => Deriver> = {
  ec: electronCash,
};

export const walletTypes: readonly string[] = Object.keys(schemes);

export function createDeriver(entry: Pick<XpubEntry, 'xpub' | 'type'>): Deriver {
  const scheme = schemes[entry.type];
  if (!scheme) throw new Error(`unknown wallet type '${entry.type}'`);
  const decoded = decodeHdPublicKey(entry.xpub);
  if (typeof decoded === 'string') throw new Error(`invalid xpub: ${decoded}`);
  return scheme(decoded.node);
}
