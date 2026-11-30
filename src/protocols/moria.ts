import { binToHex, decodeAuthenticationInstructions, hash256, vmNumberToBigInt } from '@bitauth/libauth';
import type { Output } from '@bitauth/libauth';

/**
 * Moria, a BCH-backed stablecoin (MUSD) by Riften Labs. Reference: the CashScript
 * sources in gitlab.com/riftenlabs/moria/moria-contract (v1 at its head, v0 in its
 * history).
 *
 * The "minter" is the one output holding the minting NFT of the MUSD category together
 * with the MUSD not in circulation. A loan is an output holding the BCH collateral and
 * an immutable NFT of the MUSD category whose commitment is the loan state. The
 * contracts make sure that NFTs of the MUSD category only ever sit on protocol
 * outputs, so category and capability are enough to recognise them; no contract
 * addresses are needed.
 *
 * Whatever is done to a loan together with the minter has the minter at input 0, the
 * price oracle at input 1 and the loan at input 2. Which function of the loan contract
 * ran is the number the spending input pushes right before the contract code.
 *
 * v0 (December 2024 to February 2025): the loan state names the borrower's public key
 * hash; the borrower signs to repay or to add collateral. No interest. At the end
 * ("sunset") anyone could redeem MUSD against any loan, the rest of the collateral
 * going to the borrower's address.
 *
 * v1 (since May 2025): the loan state names the hash of a key NFT, which the borrower
 * gets from a minting contract when borrowing and shows to repay, refinance or add
 * collateral. Loans carry interest, paid in MUSD to an interest contract when the loan
 * is repaid, refinanced or redeemed. Anyone can redeem MUSD against the loans with the
 * lowest interest; the rest of the collateral goes to an output only the key NFT can
 * spend ("pay to NFT hash").
 */
export interface MoriaVersion {
  name: string;
  /** Token category of MUSD (hex). */
  category: string;
  /** Functions of the loan contract by their number. */
  loanFunctions: Readonly<Record<number, string>>;
}

export const MORIA_VERSIONS: readonly MoriaVersion[] = [
  {
    name: 'v0',
    category: '4046913cba6b70b2214a048a3df92252849f481ffa1455ed7faf17243c36bf67',
    loanFunctions: { 0: 'addCollateral', 1: 'repayLoan', 2: 'sunsetRedeem' },
  },
  {
    name: 'v1',
    category: 'b38a33f750f84c5c169a6f23cb873e6e79605021585d4f3408789689ed87f366',
    loanFunctions: { 0: 'peek', 1: 'addCollateral', 2: 'repayLoan', 3: 'redeem', 4: 'refinanceLoan' },
  },
];

type TokenOutput = Pick<Output, 'token'>;

const versionOf = (output: TokenOutput | undefined): MoriaVersion | undefined => {
  if (!output?.token) return undefined;
  const category = binToHex(output.token.category);
  return MORIA_VERSIONS.find((version) => version.category === category);
};

/** A number as the BCH virtual machine encodes it (little-endian, sign bit on top). */
const number = (bytes: Uint8Array): bigint | undefined => {
  const value = vmNumberToBigInt(bytes, { requireMinimalEncoding: false });
  return typeof value === 'bigint' ? value : undefined;
};

/** The bytes an instruction pushes, if it is a push of data. */
const pushed = (instruction: object): Uint8Array | undefined => {
  const data = (instruction as { data?: unknown }).data;
  return data instanceof Uint8Array ? data : undefined;
};

/** The Moria version if `output` is its minter. */
export function minterVersion(output: TokenOutput | undefined): MoriaVersion | undefined {
  return output?.token?.nft?.capability === 'minting' ? versionOf(output) : undefined;
}

export interface MoriaLoan {
  version: MoriaVersion;
  /** Debt without interest, in MUSD base units (1 MUSD = 100). */
  principal: bigint;
  /** v0: the borrower's public key hash. v1: the hash of the key NFT. Hex. */
  borrower: string;
  /** Interest per year in basis points; v1 only. */
  interestBp: bigint | null;
  /** When interest started to run, unix seconds; v1 only. */
  since: bigint | null;
  commitment: string;
}

/**
 * The loan state if `output` is a Moria loan.
 * v0: borrower public key hash (20 bytes), principal in base units (a number).
 * v1: key NFT hash (32), principal in whole MUSD (2), interest in basis points (2),
 * time the interest runs from (4 or more).
 */
export function moriaLoan(output: TokenOutput | undefined): MoriaLoan | undefined {
  const version = versionOf(output);
  const nft = output?.token?.nft;
  if (!version || nft?.capability !== 'none') return undefined;
  const state = nft.commitment;
  const commitment = binToHex(state);
  if (version.name === 'v0') {
    const principal = state.length > 20 ? number(state.subarray(20)) : undefined;
    if (principal === undefined) return undefined;
    return { version, principal, borrower: binToHex(state.subarray(0, 20)), interestBp: null, since: null, commitment };
  }
  if (state.length < 40) return undefined;
  const principal = number(state.subarray(32, 34));
  const interestBp = number(state.subarray(34, 36));
  const since = number(state.subarray(36));
  if (principal === undefined || interestBp === undefined || since === undefined) return undefined;
  return { version, principal: principal * 100n, borrower: binToHex(state.subarray(0, 32)), interestBp, since, commitment };
}

/**
 * The number of the contract function a spending input calls: what it pushes right
 * before the contract code. Undefined if the input does not look like that.
 */
export function contractFunction(unlockingBytecode: Uint8Array): number | undefined {
  const selector = decodeAuthenticationInstructions(unlockingBytecode).at(-2);
  if (!selector || 'malformed' in selector) return undefined;
  const data = pushed(selector);
  if (data) {
    const value = number(data);
    return value === undefined ? undefined : Number(value);
  }
  // OP_1 to OP_16
  return selector.opcode >= 0x51 && selector.opcode <= 0x60 ? selector.opcode - 0x50 : undefined;
}

/** What a key NFT is known by in a v1 loan state: hash256 of its category and commitment. Hex. */
export function nftHash(output: TokenOutput | undefined): string | undefined {
  const token = output?.token;
  if (token?.nft?.capability !== 'none') return undefined;
  // Scripts see the category in the byte order of transaction hashes.
  return binToHex(hash256(Uint8Array.from([...Uint8Array.from(token.category).reverse(), ...token.nft.commitment])));
}

/** The code of the pay-to-NFT-hash contract that follows the 32-byte hash. */
const P2NFTH_CODE = '78ce7bcf7eaa87';

/** The NFT hash an input unlocks if it spends a pay-to-NFT-hash output. Hex. */
export function p2nfthHash(unlockingBytecode: Uint8Array): string | undefined {
  const code = decodeAuthenticationInstructions(unlockingBytecode).at(-1);
  const data = code ? pushed(code) : undefined;
  if (!data) return undefined;
  const hex = binToHex(data);
  return hex.length === 2 + 64 + P2NFTH_CODE.length && hex.startsWith('20') && hex.endsWith(P2NFTH_CODE) ? hex.slice(2, 66) : undefined;
}

const SATOSHIS_PER_BCH = 100000000n;
const SECONDS_PER_DAY = 86400n;

/**
 * Price (USD cents per BCH) and time of the price oracle at input 1.
 * v0: oracle public key hash (20 bytes), time (4), two sequence numbers (4 + 4), price (4).
 * v1: time (6), usage fee (2), sequence number (4), price (4).
 */
function oracle(version: MoriaVersion, commitment: Uint8Array): { price: bigint; time: bigint } | undefined {
  const [price, time] =
    version.name === 'v0'
      ? [number(commitment.subarray(32, 36)), number(commitment.subarray(20, 24))]
      : [number(commitment.subarray(12, 16)), number(commitment.subarray(0, 6))];
  return price === undefined || time === undefined || price <= 0n ? undefined : { price, time };
}

/** Interest owed on a v1 loan at `time`, as the contract computes it; 0 for v0. */
export function interestOwed(loan: MoriaLoan, time: bigint): bigint {
  if (loan.interestBp === null || loan.since === null) return 0n;
  const days = (time - loan.since + SECONDS_PER_DAY - 1n) / SECONDS_PER_DAY;
  return 1n + (loan.principal * loan.interestBp * days) / (10000n * 365n);
}

export type LoanEnding = 'repay' | 'liquidate' | 'redeem' | 'sunset_redeem';

/**
 * How a loan ended in a transaction that spends it at input 2 without creating it
 * anew, or undefined if that cannot be told.
 *
 * `repayLoan` serves the borrower and the liquidator alike. The contract asks for the
 * borrower (signature in v0, key NFT at input 3 in v1) only while the collateral covers
 * the debt with the required margin (110 % in v0, 120 % in v1) at the oracle's price;
 * below that, anyone who pays the debt gets the collateral. That same test tells the
 * two apart here; in v1 a key NFT at input 3 also makes it a repayment.
 *
 * @param spent - the loan output being spent
 * @param unlockingBytecode - of the input spending it
 * @param oracleCommitment - commitment of the oracle NFT at input 1
 * @param keyCandidate - the output spent at input 3
 */
export function loanEnding(
  spent: Output,
  unlockingBytecode: Uint8Array,
  oracleCommitment: Uint8Array | undefined,
  keyCandidate: TokenOutput | undefined,
): LoanEnding | undefined {
  const loan = moriaLoan(spent);
  if (!loan) return undefined;
  const name = loan.version.loanFunctions[contractFunction(unlockingBytecode) ?? -1];
  if (name === 'redeem') return 'redeem';
  if (name === 'sunsetRedeem') return 'sunset_redeem';
  if (name !== 'repayLoan') return undefined;
  if (nftHash(keyCandidate) === loan.borrower) return 'repay';
  const feed = oracleCommitment ? oracle(loan.version, oracleCommitment) : undefined;
  if (!feed) return undefined;
  const margin = loan.version.name === 'v0' ? 11n : 12n;
  const maxDebt = (((spent.valueSatoshis * 10n) / margin) * feed.price) / SATOSHIS_PER_BCH;
  return loan.principal + interestOwed(loan, feed.time) <= maxDebt ? 'repay' : 'liquidate';
}
