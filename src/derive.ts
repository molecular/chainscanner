import {
  base58AddressToLockingBytecode,
  base58ToBin,
  binToBase58,
  cashAddressToLockingBytecode,
  decodeHdPublicKey,
  deriveHdPublicNodeChild,
  encodeLockingBytecodeP2pkh,
  hash160,
  hexToBin,
  lockingBytecodeToCashAddress,
  secp256k1,
  sha256,
  utf8ToBin,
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
  /** Set when a chain has exactly this many addresses: no walk to the gap limit. */
  count?: number;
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

/**
 * The xpub with the parent fingerprint and child index set to zero. Some wallets export an
 * account xpub that claims depth zero but still names a parent or child index; strict decoders
 * refuse that. Neither field plays a part in deriving addresses.
 */
function withoutOrigin(xpub: string): string {
  const bytes = base58ToBin(xpub);
  if (typeof bytes === 'string' || bytes.length !== 82) return xpub;
  const payload = bytes.slice(0, 78);
  payload.fill(0, 5, 13);
  return binToBase58(Uint8Array.from([...payload, ...sha256.hash(sha256.hash(payload)).slice(0, 4)]));
}

function electronCashXpub(xpub: string): Deriver {
  let decoded = decodeHdPublicKey(xpub);
  if (typeof decoded === 'string' && decoded.includes('depth of zero')) decoded = decodeHdPublicKey(withoutOrigin(xpub));
  if (typeof decoded === 'string') throw new Error(`invalid xpub: ${decoded}`);
  return electronCash(decoded.node);
}

/**
 * Old Electrum wallet (before BIP32, "classic" in Electron Cash): the master public key is 128 hex
 * characters, an uncompressed public key without its leading 04. The key of address i is the master
 * key plus sha256d("i:chain:" + master key) times G, with chain 0 for receiving and 1 for change;
 * addresses are P2PKH of the uncompressed key.
 */
function electrumOld(masterPublicKey: string): Deriver {
  if (!/^[0-9a-fA-F]{128}$/.test(masterPublicKey)) throw new Error('invalid master public key: expected 128 hex characters');
  const key = hexToBin(masterPublicKey);
  const master = Uint8Array.from([4, ...key]);
  return {
    chains: [0, 1],
    derive(chain, index) {
      const tweak = sha256.hash(sha256.hash(Uint8Array.from([...utf8ToBin(`${index}:${chain}:`), ...key])));
      const publicKey = secp256k1.addTweakPublicKeyUncompressed(master, tweak);
      if (typeof publicKey === 'string') throw new Error(`invalid master public key: ${publicKey}`);
      const lockingBytecode = encodeLockingBytecodeP2pkh(hash160(publicKey));
      return { chain, index, address: cashAddress(lockingBytecode), lockingBytecode };
    },
  };
}

/**
 * A single address instead of an xpub, for wallets that have none (imported addresses
 * or keys). A CashAddress with or without the `bitcoincash:` prefix, or a legacy address.
 */
function singleAddress(text: string): Deriver {
  const cash = cashAddressToLockingBytecode(text.includes(':') ? text : `bitcoincash:${text}`);
  const decoded = typeof cash === 'string' ? base58AddressToLockingBytecode(text) : cash;
  if (typeof decoded === 'string') throw new Error(`invalid address: ${text}`);
  const lockingBytecode = decoded.bytecode;
  const derived = { chain: 0, index: 0, address: cashAddress(lockingBytecode), lockingBytecode };
  return { chains: [0], count: 1, derive: () => derived };
}

const schemes: Record<string, (key: string) => Deriver> = {
  ec: electronCashXpub,
  electrum_old: electrumOld,
  address: singleAddress,
};

export const walletTypes: readonly string[] = Object.keys(schemes);

export function createDeriver(entry: Pick<XpubEntry, 'xpub' | 'type'>): Deriver {
  const scheme = schemes[entry.type];
  if (!scheme) throw new Error(`unknown wallet type '${entry.type}'`);
  return scheme(entry.xpub);
}
