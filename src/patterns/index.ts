import { cauldron, guanaco } from '../pools.ts';
import type { Pattern } from '../types.ts';
import { paryonLoanChanges } from './paryon-loan-changes.ts';
import { paryonLoanCreations } from './paryon-loan-creations.ts';
import { paryonRedemptions } from './paryon-redemptions.ts';
import { paryonStaking } from './paryon-staking.ts';
import { poolCreations } from './pool-creations.ts';
import { poolWithdrawals } from './pool-withdrawals.ts';

/** Exchanges whose pools share the Cauldron contract structure; they are one pattern. */
const dexes = [cauldron, guanaco];

export const poolCreationsPattern = poolCreations(dexes);
export const poolWithdrawalsPattern = poolWithdrawals(dexes);

/** Every transaction is run through each of these. */
export { paryonLoanChanges, paryonLoanCreations, paryonRedemptions, paryonStaking };

export const patterns: readonly Pattern[] = [
  poolCreationsPattern,
  poolWithdrawalsPattern,
  paryonLoanCreations,
  paryonLoanChanges,
  paryonRedemptions,
  paryonStaking,
];
