import { binToHex } from '@bitauth/libauth';
import type { Output } from '@bitauth/libauth';

/**
 * ParyonUSD (PUSD), a BCH-backed stablecoin. Reference: the CashScript sources in the
 * npm package `@paryonusd/contracts`.
 *
 * A loan is an output holding the BCH collateral and a mutable NFT of the PUSD token
 * category whose commitment is the loan state. The output right after it (the
 * "sidecar") holds an NFT whose category is unique to the loan; the borrower holds
 * the minting NFT of that category as the key to the loan. That category is used as
 * the loan's id here.
 *
 * A loan is spent together with its sidecar and, right after those two, a "function"
 * NFT of the PUSD category with a one-byte commitment that says what is being done.
 * The contracts make sure that mutable and minting NFTs of the PUSD category only
 * ever sit on protocol outputs, so the category and capability are enough to
 * recognise them; no contract addresses are needed. The contracts were deployed more
 * than once, each time with a token category of its own.
 */
export const PUSD_CATEGORIES: readonly string[] = [
  // The token in use (deployed around block 948600).
  '2469acc5afa4b10cb5b5c04afb89c3a3ffd61c5da9c01e26d00951cae2a02544',
  // An earlier deployment of the same contracts, used around blocks 947400 to 948100.
  '6c47906ae20adfb3400baf6242802e5c03761f4e90574894d371ca2e8b2c7746',
];

/** Loan functions by the commitment byte of their NFT. */
export const LOAN_FUNCTIONS: Readonly<Record<number, string>> = {
  0x01: 'liquidate',
  0x02: 'manage',
  0x03: 'redeem',
  0x04: 'startRedemption',
  0x05: 'swapInRedemption',
  0x06: 'swapOutRedemption',
  0x07: 'payInterest',
  0x08: 'changeInterest',
};

type TokenOutput = Pick<Output, 'token'>;

const isPusd = (output: TokenOutput | undefined) =>
  output?.token !== undefined && PUSD_CATEGORIES.includes(binToHex(output.token.category));

/**
 * Loan state (27 bytes): 0x01, borrowed amount (6, little-endian), amount being
 * redeemed (6), status (1), last period interest was paid (4), current and next
 * interest rate (2 + 2), interest manager settings (5).
 */
const LOAN_STATE_LENGTH = 27;

/** The debt of a loan output in PUSD base units, or undefined if the output is not a loan. */
export function loanDebt(output: TokenOutput | undefined): bigint | undefined {
  const nft = isPusd(output) ? output!.token!.nft : undefined;
  if (nft?.capability !== 'mutable') return undefined;
  if (nft.commitment.length !== LOAN_STATE_LENGTH || nft.commitment[0] !== 0x01) return undefined;
  return nft.commitment.subarray(1, 7).reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);
}

/** The loan id (hex) if `output` is the sidecar of a loan. */
export function sidecarLoanId(output: TokenOutput | undefined): string | undefined {
  const token = output?.token;
  const isSidecar =
    token?.nft?.capability === 'none' && token.nft.commitment.length === 1 && token.nft.commitment[0] === 0x01 && !isPusd(output);
  return isSidecar ? binToHex(token!.category) : undefined;
}

/** The function byte if `output` is a loan function NFT. */
export function loanFunction(output: TokenOutput | undefined): number | undefined {
  const nft = isPusd(output) ? output!.token!.nft : undefined;
  return nft?.capability === 'none' && nft.commitment.length === 1 ? nft.commitment[0] : undefined;
}

/** True for the Borrowing contract's output, which holds the PUSD supply under a minting NFT. */
export const isBorrowingContract = (output: TokenOutput | undefined): boolean =>
  isPusd(output) && output!.token!.nft?.capability === 'minting';

/**
 * What a transaction did to the loan it holds at output `vout`: `borrow` if it
 * created the loan, otherwise the name of the loan function it ran.
 */
export function loanEvent(outputs: readonly TokenOutput[], vout: number): string | undefined {
  if (loanDebt(outputs[vout]) === undefined) return undefined;
  const code = loanFunction(outputs[vout + 2]);
  if (code !== undefined) return LOAN_FUNCTIONS[code] ?? `function-0x${code.toString(16).padStart(2, '0')}`;
  return isBorrowingContract(outputs[0]) ? 'borrow' : undefined;
}

/**
 * Stability pool token categories, one per deployment (same order as PUSD_CATEGORIES).
 * PUSD staked in the pool is represented by a "staking receipt": an immutable NFT of
 * this category held by the staker, with commitment `epoch (4 bytes) + staked amount`.
 * The pool itself and the per-epoch Payout contracts carry minting NFTs of the category.
 */
export const STABILITY_POOL_CATEGORIES: readonly string[] = [
  '7708645a7f30e97003573d9322202960a560a87527bef3666a30044a0dfdfa81',
  '2c84477f62c39c9062d495c499997cc1e5746249e3f5cd7262ecb0badb0d4c8a',
];

const isPool = (output: TokenOutput | undefined) =>
  output?.token !== undefined && STABILITY_POOL_CATEGORIES.includes(binToHex(output.token.category));

/** True for the stability pool and for Payout contracts (minting NFT of the pool category). */
export const isPoolContract = (output: TokenOutput | undefined): boolean =>
  isPool(output) && output!.token!.nft?.capability === 'minting';

/** The function byte if `output` is a stability pool function NFT (0x01 add, 0x04 withdraw). */
export function poolFunction(output: TokenOutput | undefined): number | undefined {
  const nft = isPool(output) ? output!.token!.nft : undefined;
  return nft?.capability === 'none' && nft.commitment.length === 1 ? nft.commitment[0] : undefined;
}

/** PUSD amount on an output without NFT, e.g. the pool's token sidecar or a payment. */
export const pusdAmount = (output: TokenOutput | undefined): bigint | undefined =>
  isPusd(output) && !output!.token!.nft ? output!.token!.amount : undefined;

export interface StakingReceipt {
  epoch: number;
  /** Staked PUSD in base units. */
  amount: bigint;
}

/** The staking receipt on `output`, if it holds one. */
export function stakingReceipt(output: TokenOutput | undefined): StakingReceipt | undefined {
  const nft = isPool(output) ? output!.token!.nft : undefined;
  // Function NFTs have one byte; a receipt has the epoch and at least an empty amount.
  if (nft?.capability !== 'none' || nft.commitment.length < 4) return undefined;
  const epoch = new DataView(nft.commitment.buffer, nft.commitment.byteOffset, 4).getUint32(0, true);
  // The amount is a script number: little-endian, the top bit of the last byte is the sign.
  const bytes = nft.commitment.subarray(4);
  const magnitude = bytes.reduceRight(
    (value, byte, i) => (value << 8n) | BigInt(i === bytes.length - 1 ? byte & 0x7f : byte),
    0n,
  );
  return { epoch, amount: magnitude };
}
