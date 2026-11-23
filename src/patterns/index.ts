import { cauldron, guanaco } from '../pools.ts';
import type { Pattern } from '../types.ts';
import { poolCreations } from './pool-creations.ts';
import { poolWithdrawals } from './pool-withdrawals.ts';

export const cauldronPoolCreations = poolCreations(cauldron);
export const cauldronPoolWithdrawals = poolWithdrawals(cauldron);
export const guanacoPoolCreations = poolCreations(guanaco);
export const guanacoPoolWithdrawals = poolWithdrawals(guanaco);

/** Every transaction is run through each of these. */
export const patterns: readonly Pattern[] = [
  cauldronPoolCreations,
  cauldronPoolWithdrawals,
  guanacoPoolCreations,
  guanacoPoolWithdrawals,
];
