import { binToHex } from '@bitauth/libauth';
import type { Output } from '@bitauth/libauth';

/**
 * FundMe.cash, crowdfunding with refundable pledges. All campaigns live at one
 * contract address, each as an output that holds the pledged BCH and an NFT of the
 * FundMe token category describing the campaign. A pledge adds BCH to that output
 * and gives the pledger a receipt NFT of the same category; with the receipt the
 * pledge can be taken back while the campaign has not paid out. If the campaign
 * reaches its goal, its owner claims the BCH in a transaction that does not involve
 * the pledgers; the receipt stays behind as a keepsake.
 *
 * No source was at hand; the layout of the 40-byte commitments is read off
 * transactions (all numbers little-endian):
 *   campaign: goal in satoshis (6), payout hash (20), end block (4), 1 byte,
 *             number of pledges so far (4), campaign id (4), 1 byte
 *   receipt:  pledged satoshis (padded to 27), end block (4), pledge id (4),
 *             campaign id (4), 1 byte
 * A campaign's NFT is minting or mutable, a receipt immutable.
 */
export const FUNDME_CATEGORY = '483745b8b16870e60acbdb400c7973672835002acbcdc39b09d9074e10eac964';
const COMMITMENT_LENGTH = 40;

type TokenOutput = Pick<Output, 'token'>;

const number = (bytes: Uint8Array) => bytes.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);

function commitment(output: TokenOutput | undefined, receipt: boolean): Uint8Array | undefined {
  const token = output?.token;
  if (!token?.nft || binToHex(token.category) !== FUNDME_CATEGORY) return undefined;
  if ((token.nft.capability === 'none') !== receipt || token.nft.commitment.length !== COMMITMENT_LENGTH) return undefined;
  return token.nft.commitment;
}

export interface Campaign {
  id: number;
  goalSats: bigint;
  endHeight: number;
  pledges: number;
}

/** The campaign held by `output`, if it is a campaign output. */
export function campaign(output: TokenOutput | undefined): Campaign | undefined {
  const bytes = commitment(output, false);
  if (!bytes) return undefined;
  return {
    id: Number(number(bytes.subarray(35, 39))),
    goalSats: number(bytes.subarray(0, 6)),
    endHeight: Number(number(bytes.subarray(26, 30))),
    pledges: Number(number(bytes.subarray(31, 35))),
  };
}

export interface PledgeReceipt {
  campaignId: number;
  pledgeId: number;
  sats: bigint;
  endHeight: number;
}

/** The pledge receipt on `output`, if it holds one. */
export function pledgeReceipt(output: TokenOutput | undefined): PledgeReceipt | undefined {
  const bytes = commitment(output, true);
  if (!bytes) return undefined;
  return {
    campaignId: Number(number(bytes.subarray(35, 39))),
    pledgeId: Number(number(bytes.subarray(31, 35))),
    sats: number(bytes.subarray(0, 27)),
    endHeight: Number(number(bytes.subarray(27, 31))),
  };
}
