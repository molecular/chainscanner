import { binToHex, decodeAuthenticationInstructions } from '@bitauth/libauth';
import { cashAddress } from '../derive.ts';
import type { Pattern, TxOutput } from '../types.ts';
import { bch, isoTime } from './util.ts';

/**
 * Code of the minting contract known so far (first used by the BitCats Heroes collection). Its redeem script
 * is four parameters (start of the category, the seller's public key hash, two numbers) followed by this.
 */
export const MINT_CODE =
  '5479009c63537a00ce547f7588c0009dc3529d00cd00c78800d100ce8800cc00c65279939d00cf527f7781768b537aa16900d202' +
  'feed52798b52807e8802e80351cc789d51cd51c78851d100ce01207f758851d27b8b52808802200351c6537a947c947c94760222' +
  '029f63c4529d67c4539d52cc789d52d1008851c752cd788875686d7551675479519c635579a9537988567a567aadc3519d00ce82' +
  '7700a06300cf527f77817653799c00c602c608a19a63c4519d00d1008867c4529d00cc02e8039d00d100ce8800cf00d28800cd00' +
  'c78802bc0251cc00c652799400cc949d51d1008851cd0376a91456797e0288ac7e88756875686d6d755167547a529d5479a9537a' +
  '88547a547aadc3529dc0009d00ce827700a06900cc00c69d00d100ce8800cf00d28800cd00c788c4539d52d1008851c752cd8851' +
  'cd567f75066a0442434d528851d100877777776868';

const category = (output: TxOutput | undefined) => (output?.token ? binToHex(output.token.category) : undefined);
const isMinting = (output: TxOutput | undefined) => output?.token?.nft?.capability === 'minting';

/** True if the unlocking bytecode reveals a redeem script that ends with the minting contract's code. */
function spendsMintContract(unlockingBytecode: Uint8Array): boolean {
  const last = decodeAuthenticationInstructions(unlockingBytecode).at(-1);
  return last !== undefined && 'data' in last && binToHex(last.data as Uint8Array).endsWith(MINT_CODE);
}

/**
 * NFT bought from a minting contract: a contract that holds the minting NFT of a
 * collection creates a new NFT for whoever pays its price. Recognised by the
 * contract's code (MINT_CODE) and checked against the shape of such a purchase:
 *  - scanned wallets pay, and every other input is the contract with its minting NFT,
 *    which goes back to the address it came from (the contract carries on);
 *  - the transaction has more NFTs of that category after than before, and scanned
 *    wallets get some of them;
 *  - no other tokens are involved.
 *
 * One row per category. `nft_count` and `nft_commitments` are the new NFTs the
 * wallets received. `bch_delta` is the wallets' balance change in the whole
 * transaction (price, the BCH sitting on the NFT outputs and the fee all included);
 * `contract_bch_delta` is how much the contract's balance grew, i.e. the price.
 *
 * The shape alone is not enough: other contracts hand out a receipt NFT for BCH that
 * is deposited, not spent.
 */
export const nftMints: Pattern = {
  name: 'nft-mints',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'token_category',
    'nft_count',
    'nft_commitments',
    'contract_address',
    'contract_bch_delta',
    'bch_delta',
    'tx_fee_bch',
  ],
  match(ctx) {
    const foreign = ctx.inputs.filter((input) => !input.prevout?.owner);
    if (foreign.length === 0 || foreign.length === ctx.inputs.length) return [];
    if (!foreign.every((input) => isMinting(input.prevout) && spendsMintContract(ctx.tx.inputs[input.index]!.unlockingBytecode))) return [];
    const contracts = new Map<string, TxOutput>(foreign.map((input) => [category(input.prevout)!, input.prevout!]));
    const involved = [...ctx.inputs.map((input) => input.prevout), ...ctx.outputs];
    if (involved.some((output) => output?.token && !contracts.has(category(output)!))) return [];

    const rows = [];
    for (const [minted, contract] of [...contracts].sort(([a], [b]) => a.localeCompare(b))) {
      const locking = binToHex(contract.lockingBytecode);
      const of = (output: TxOutput | undefined) => category(output) === minted && output!.token!.nft !== undefined;
      const continued = ctx.outputs.filter((output) => of(output) && isMinting(output) && binToHex(output.lockingBytecode) === locking);
      const before = ctx.inputs.filter((input) => of(input.prevout)).length;
      const after = ctx.outputs.filter(of).length;
      const received = ctx.outputs.filter((output) => of(output) && output.owner && !isMinting(output));
      const spent = ctx.inputs.filter((input) => of(input.prevout) && input.prevout!.owner).length;
      // The wallets must end up with new NFTs, not just get back ones they put in.
      if (continued.length === 0 || after <= before || spent > 0 || received.length === 0) return [];
      const contractBefore = ctx.inputs.reduce((sum, input) => (binToHex(input.prevout!.lockingBytecode) === locking ? sum + input.prevout!.valueSatoshis : sum), 0n);
      const contractAfter = ctx.outputs.reduce((sum, output) => (binToHex(output.lockingBytecode) === locking ? sum + output.valueSatoshis : sum), 0n);
      rows.push({
        txid: ctx.txid,
        height: ctx.height,
        timestamp: isoTime(ctx.timestamp),
        wallet_name: ctx.wallets.join('+'),
        token_category: minted,
        nft_count: received.length,
        nft_commitments: received.map((output) => binToHex(output.token!.nft!.commitment)).join(' '),
        contract_address: cashAddress(contract.lockingBytecode),
        contract_bch_delta: bch(contractAfter - contractBefore),
        bch_delta: bch(ctx.walletDelta.satoshis),
        tx_fee_bch: bch(ctx.fee),
      });
    }
    return rows;
  },
};
