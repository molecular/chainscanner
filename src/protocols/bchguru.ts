import { binToHex } from '@bitauth/libauth';
import type { Output } from '@bitauth/libauth';

/**
 * BCH Guru event predictions (bch.guru). Two parties bet tokens against each other
 * on the outcome of an event; an oracle decides who gets the pot.
 *
 * No source was at hand; the structure is read off transactions:
 *
 *   offer:  the bettor creates a new token category and puts its minting NFT (empty
 *           commitment) into an offer contract; the tokens offered go to the output
 *           right after it, at a fixed "sidecar" address. The category identifies
 *           the offer and everything that follows from it.
 *   refund: the offer and its sidecar are spent and the tokens go back.
 *   match:  two offers are spent together. Each side gets a position: the offer's
 *           NFT moves to a position contract, its commitment now the stake (4 bytes,
 *           little-endian) followed by the locking bytecode to pay out to. The
 *           stakes of both sides go to the pot, at a fixed address. Tokens offered
 *           but not matched are paid back or stay on offer.
 *   payout: the two positions and the pot are spent; the pot, less a fee, goes to
 *           the payout script of the winner.
 */
export const SIDECAR_LOCKING = 'aa2072e2c8f4ffbc409d5509e0fdd8e1194ad19caf362a8ca8106a972fe9e66732ba87';
export const POT_LOCKING = 'aa20f080dd100cda002cbf59728e8945fa472131f14517006c075d68c98dbe2fc33487';

type ContractOutput = Pick<Output, 'token' | 'lockingBytecode'>;

const isP2sh32 = (lockingBytecode: Uint8Array) => lockingBytecode.length === 35 && lockingBytecode[0] === 0xaa;
const mintingNft = (output: ContractOutput | undefined) =>
  output?.token?.nft?.capability === 'minting' && isP2sh32(output.lockingBytecode) ? output.token.nft.commitment : undefined;

/** The offer id (its token category, hex) if `output` holds an offer: `next` must be its sidecar. */
export function offerId(output: ContractOutput | undefined, next: ContractOutput | undefined): string | undefined {
  if (mintingNft(output)?.length !== 0 || !next?.token || binToHex(next.lockingBytecode) !== SIDECAR_LOCKING) return undefined;
  return binToHex(output!.token!.category);
}

export interface Position {
  offerId: string;
  /** Tokens this side put into the pot. */
  stake: bigint;
  /** Locking bytecode (hex) the winnings are paid to. */
  payoutLocking: string;
}

/** The position held by `output`, if it is one. */
export function position(output: ContractOutput | undefined): Position | undefined {
  const commitment = mintingNft(output);
  // Four bytes of stake and at least a P2SH20 locking bytecode.
  if (!commitment || commitment.length < 4 + 23) return undefined;
  return {
    offerId: binToHex(output!.token!.category),
    stake: commitment.subarray(0, 4).reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n),
    payoutLocking: binToHex(commitment.subarray(4)),
  };
}

/** True if `output` is the pot of a match. */
export const isPot = (output: ContractOutput | undefined): boolean =>
  output?.token !== undefined && binToHex(output.lockingBytecode) === POT_LOCKING;
