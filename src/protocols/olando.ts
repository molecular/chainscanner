import { createHash } from 'node:crypto';
import { binToHex, decodeAuthenticationInstructions, encodeAuthenticationInstructions } from '@bitauth/libauth';

/**
 * Olando (OLA) can be bought through its issuance fund: the buyer trades with
 * Cauldron pools as usual, and the fund (input 0 of the transaction) issues new OLA
 * on top, 90 % of the amount bought. Bought and issued tokens together are split in
 * half between the buyer and the council's fund, so the buyer ends up with 95 % of
 * what came out of the pools. For the buyer it is a swap of BCH for OLA.
 */

/**
 * SHA-256 of the code of Olando's IssuanceFund contract (source: github.com/mainnet-pat/olando,
 * contracts/IssuanceFund.cash). The redeem script is the contract's two parameters,
 * the council's and the admin's locking bytecode, followed by this code.
 */
export const ISSUANCE_FUND_CODE_HASH = 'cd7aacdb11321a205357656967130596431b3fabd3f92c759f811c34a1cd72c1';

/** True if the unlocking bytecode reveals the IssuanceFund contract. */
export function spendsIssuanceFund(unlockingBytecode: Uint8Array): boolean {
  const last = decodeAuthenticationInstructions(unlockingBytecode).at(-1);
  if (!last || !('data' in last)) return false;
  const redeem = decodeAuthenticationInstructions(last.data as Uint8Array);
  if (redeem.length < 3 || !('data' in redeem[0]!) || !('data' in redeem[1]!)) return false;
  return createHash('sha256').update(encodeAuthenticationInstructions(redeem.slice(2))).digest('hex') === ISSUANCE_FUND_CODE_HASH;
}
