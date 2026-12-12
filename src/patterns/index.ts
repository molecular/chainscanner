import { cauldron, guanaco } from '../protocols/pools.ts';
import type { Pattern } from '../types.ts';
import { anyHedge } from './anyhedge.ts';
import { bchGuru } from './bchguru.ts';
import { blockOrder } from './block-order.ts';
import { cashFusion } from './cashfusion.ts';
import { cashShuffle } from './cashshuffle.ts';
import { flipstarter } from './flipstarter.ts';
import { fundMe } from './fundme.ts';
import { moriaLoans } from './moria-loans.ts';
import { moriaRedemptions } from './moria-redemptions.ts';
import { nftMints } from './nft-mints.ts';
import { paryonLoanChanges } from './paryon-loan-changes.ts';
import { paryonLoanCreations } from './paryon-loan-creations.ts';
import { paryonRedemptions } from './paryon-redemptions.ts';
import { paryonStaking } from './paryon-staking.ts';
import { poolCreations } from './pool-creations.ts';
import { poolWithdrawals } from './pool-withdrawals.ts';
import { swaps } from './swaps.ts';
import { tapSwap } from './tapswap.ts';
import { tokenIssuance } from './token-issuance.ts';
import { bchTransfers, tokenGenesis, tokenTransfers, unaccounted } from './transfers.ts';
import { walletAddresses } from './wallet-addresses.ts';
import { walletHistory } from './wallet-history.ts';

/** Exchanges whose pools share the Cauldron contract structure; they are one pattern. */
const dexes = [cauldron, guanaco];

export const poolCreationsPattern = poolCreations(dexes);
export const poolWithdrawalsPattern = poolWithdrawals(dexes);
export const poolSwaps = swaps(dexes);

/** Every transaction is run through each of these. */
export { anyHedge, bchGuru, bchTransfers, blockOrder, cashFusion, cashShuffle, flipstarter, fundMe, moriaLoans, moriaRedemptions, nftMints, paryonLoanChanges, paryonLoanCreations, paryonRedemptions, paryonStaking, tapSwap, tokenGenesis, tokenIssuance, tokenTransfers, unaccounted, walletAddresses, walletHistory };

export const patterns: readonly Pattern[] = [
  poolCreationsPattern,
  poolWithdrawalsPattern,
  poolSwaps,
  paryonLoanCreations,
  paryonLoanChanges,
  paryonRedemptions,
  paryonStaking,
  moriaLoans,
  moriaRedemptions,
  anyHedge,
  tapSwap,
  fundMe,
  bchGuru,
  cashFusion,
  cashShuffle,
  flipstarter,
  nftMints,
  tokenIssuance,
  bchTransfers,
  tokenTransfers,
  tokenGenesis,
  unaccounted,
  blockOrder,
  walletHistory,
  walletAddresses,
];
