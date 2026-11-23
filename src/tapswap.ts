import {
  binToHex,
  decodeAuthenticationInstructions,
  encodeDataPush,
  encodeLockingBytecodeP2sh20,
  flattenBinArray,
  hash160,
  hexToBin,
  vmNumberToBigInt,
} from '@bitauth/libauth';
import type { AuthenticationInstruction } from '@bitauth/libauth';

/**
 * TapSwap, a marketplace for CashTokens. Offers are announced with an `MPSW`
 * OP_RETURN: a maker locks BCH or tokens
 * in a contract that anyone may spend by paying the maker what they asked for, plus a
 * fee to the marketplace. The maker can take the offer back at any time.
 *
 * The contract is a P2SH20 output whose redeem script is seven parameters followed by
 * fixed code. No source was available; the meaning of the parameters is read off the
 * code:
 *
 *   take:   output[this input's index] pays the maker at least `wantSats` and carries
 *           the wanted token (category, NFT commitment, at least `wantAmount`);
 *           output 2 pays `feeSats` to the marketplace. Unlocked with two empty pushes.
 *   cancel: unlocked with the maker's public key and signature.
 *
 * The transaction that creates an offer says so in an OP_RETURN:
 *   "MPSW" <version> <contract id> <marketplace pkh> <wantSats> <wantCategory>
 *   <wantCommitment> <wantAmount> <maker pkh> <feeSats>
 * where the contract id is the first four bytes of the sha256 of the code.
 */
export const OFFER_CODE =
  '5779008763c0cc78a269c0d1527988c0d2537988c0d35479a2690376a91455797e0288ac7ec0cd78880376a91457797e0288ac7e' +
  '52cd788852cc59799d6d675879a955798857795979ad686d6d6d6d7551';
export const OFFER_CONTRACT_ID = '3d400caf';
const MARKER = '4d505357'; // "MPSW"

export interface Offer {
  /** Fee the taker pays to the marketplace. */
  feeSats: bigint;
  marketplacePkh: string;
  makerPkh: string;
  wantSats: bigint;
  /**
   * Wanted token category in the usual (explorer) byte order, '' if the maker wants
   * BCH only. For an NFT with a capability the contract compares 33 bytes; the
   * capability byte is left out here.
   */
  wantCategory: string;
  wantCommitment: string;
  wantAmount: bigint;
  /** The parameters as they are pushed in the redeem script. */
  pushed: Uint8Array[];
}

/** The data an instruction pushes, including the one-byte numbers pushed by OP_1 to OP_16. */
function pushedData(instruction: AuthenticationInstruction): Uint8Array | undefined {
  if ('data' in instruction) return instruction.data;
  if (instruction.opcode >= 0x51 && instruction.opcode <= 0x60) return Uint8Array.of(instruction.opcode - 0x50);
  return undefined;
}

function number(bytes: Uint8Array): bigint | undefined {
  const value = vmNumberToBigInt(bytes, { requireMinimalEncoding: false });
  return typeof value === 'bigint' ? value : undefined;
}

/** Parameters in redeem script order: fee, marketplace, maker, amount, commitment, category, sats. */
function offer(pushed: Uint8Array[]): Offer | undefined {
  const [fee, marketplace, maker, amount, commitment, category, sats] = pushed;
  if (pushed.length !== 7 || marketplace!.length !== 20 || maker!.length !== 20) return undefined;
  const feeSats = number(fee!);
  const wantAmount = number(amount!);
  const wantSats = number(sats!);
  if (feeSats === undefined || wantAmount === undefined || wantSats === undefined) return undefined;
  return {
    feeSats,
    marketplacePkh: binToHex(marketplace!),
    makerPkh: binToHex(maker!),
    wantSats,
    // Scripts see a category in transaction byte order, the reverse of how it is written.
    wantCategory: binToHex(category!.slice(0, 32).reverse()),
    wantCommitment: binToHex(commitment!),
    wantAmount,
    pushed,
  };
}

export interface OfferSpend extends Offer {
  kind: 'take' | 'cancel';
}

/** The offer an input spends, if its unlocking bytecode reveals the offer contract. */
export function parseOfferSpend(unlockingBytecode: Uint8Array): OfferSpend | undefined {
  const args = decodeAuthenticationInstructions(unlockingBytecode);
  const last = args.at(-1);
  if (args.length !== 3 || !last || !('data' in last)) return undefined;
  const code = hexToBin(OFFER_CODE);
  const redeem = last.data as Uint8Array;
  if (redeem.length <= code.length || binToHex(redeem.subarray(redeem.length - code.length)) !== OFFER_CODE) return undefined;
  const pushed = decodeAuthenticationInstructions(redeem.subarray(0, redeem.length - code.length)).map(pushedData);
  if (pushed.some((data) => data === undefined)) return undefined;
  const parsed = offer(pushed as Uint8Array[]);
  const selector = pushedData(args[1]!);
  if (!parsed || !selector) return undefined;
  return { ...parsed, kind: selector.length === 0 ? 'take' : 'cancel' };
}

export interface OfferAnnouncement {
  /** Undefined if the announcement is for a contract other than OFFER_CODE or cannot be read. */
  offer?: Offer;
  contractId: string;
}

/** The offer announced by an OP_RETURN output, if `lockingBytecode` is an MPSW announcement. */
export function parseOfferAnnouncement(lockingBytecode: Uint8Array): OfferAnnouncement | undefined {
  if (lockingBytecode[0] !== 0x6a) return undefined;
  const pushes = decodeAuthenticationInstructions(lockingBytecode.subarray(1)).map(pushedData);
  if (pushes.some((data) => data === undefined)) return undefined;
  const [marker, , id, marketplace, sats, category, commitment, amount, maker, fee] = pushes as Uint8Array[];
  if (!marker || !id || binToHex(marker) !== MARKER) return undefined;
  const contractId = binToHex(id);
  if (contractId !== OFFER_CONTRACT_ID || pushes.length !== 10) return { contractId };
  return { contractId, offer: offer([fee!, marketplace!, maker!, amount!, commitment!, category!, sats!]) };
}

/** The locking bytecode of the contract output holding `offer`. */
export function offerLockingBytecode({ pushed }: Offer): Uint8Array {
  const redeem = flattenBinArray([...pushed.map((data) => encodeDataPush(data)), hexToBin(OFFER_CODE)]);
  return encodeLockingBytecodeP2sh20(hash160(redeem));
}
