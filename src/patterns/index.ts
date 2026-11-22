import type { Pattern } from '../types.ts';
import { cauldronPoolCreations } from './cauldron-pool-creations.ts';
import { cauldronPoolWithdrawals } from './cauldron-pool-withdrawals.ts';

/** Every transaction is run through each of these. */
export const patterns: readonly Pattern[] = [cauldronPoolCreations, cauldronPoolWithdrawals];
