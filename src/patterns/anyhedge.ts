import { binToHex, encodeLockingBytecodeP2pkh, hash160, hexToBin } from '@bitauth/libauth';
import { parseAnyHedgeSpend } from '../protocols/anyhedge.ts';
import type { AnyHedgeSpend } from '../protocols/anyhedge.ts';
import { cashAddress } from '../derive.ts';
import type { ChainAccess, Pattern, Row, TxContext } from '../types.ts';
import { bch, isoTime } from './util.ts';

/** A contract address is used once; an address with a long history is something else. */
const MAX_CONTRACT_HISTORY = 20;

const isP2sh = (lockingBytecode: Uint8Array) =>
  (lockingBytecode.length === 23 && lockingBytecode[0] === 0xa9) || (lockingBytecode.length === 35 && lockingBytecode[0] === 0xaa);

/** Which side of the contract the scanned wallets are on, judged by the addresses they use in this transaction. */
function side(contract: AnyHedgeSpend, ctx: TxContext): string {
  const own = new Set(
    [...ctx.inputs.map((input) => input.prevout), ...ctx.outputs].flatMap((output) =>
      output?.owner ? [binToHex(output.lockingBytecode)] : [],
    ),
  );
  // A lock script or public key that is not known (v0.10) is empty and matches nothing.
  const p2pkh = (publicKey: string) => (publicKey === '' ? '' : binToHex(encodeLockingBytecodeP2pkh(hash160(hexToBin(publicKey)))));
  const sides = [];
  if (own.has(contract.shortLockScript) || own.has(p2pkh(contract.shortPublicKey))) sides.push('short');
  if (own.has(contract.longLockScript) || own.has(p2pkh(contract.longPublicKey))) sides.push('long');
  return sides.join('+');
}

/** Where a funded output was spent; stored in the cache, so plain JSON. */
interface Settlement {
  /** False if the output was spent by something that is not an AnyHedge settlement. */
  anyHedge: boolean;
  txid?: string;
  /** Index of the spending input in that transaction. */
  input?: number;
}

/**
 * The settlement of the contract funded at `txid:vout`, if that output has been
 * spent. Found through the history of the contract's address.
 */
async function findSettlement(txid: string, vout: number, address: string, chain: ChainAccess): Promise<Settlement | undefined> {
  const history = await chain.addressHistory(address);
  if (history.length > MAX_CONTRACT_HISTORY) return { anyHedge: false };
  for (const candidate of history) {
    if (candidate === txid) continue;
    const tx = await chain.transaction(candidate);
    const input = tx.inputs.findIndex((spent) => binToHex(spent.outpointTransactionHash) === txid && spent.outpointIndex === vout);
    if (input < 0) continue;
    const contract = parseAnyHedgeSpend(tx.inputs[input]!.unlockingBytecode);
    return contract ? { anyHedge: true, txid: candidate, input } : { anyHedge: false };
  }
  return undefined;
}

/**
 * AnyHedge contracts (v0.10 to v0.12) the scanned wallets took part in, in up to two rows:
 *  - `funding`: a wallet pays into the contract. Only when the wallet funds the
 *    contract itself; if it paid a service that funds on its behalf, that payment is
 *    a plain transfer and there is no funding row.
 *  - `settlement`: the contract pays out. `funding_txid` names the funding
 *    transaction either way.
 *
 * `bch_delta` is the change of the wallets' balance in the transaction. `side` is
 * `short` or `long`, judged by the wallet addresses in the contract. The funding
 * row is only written once the contract has been settled, because that is when the
 * contract becomes recognisable; until then the funding is in unaccounted.csv.
 */
export const anyHedge: Pattern = {
  name: 'anyhedge',
  columns: [
    'txid',
    'height',
    'timestamp',
    'wallet_name',
    'event',
    'version',
    'contract_address',
    'side',
    'bch_delta',
    'settlement_type',
    'short_payout_bch',
    'long_payout_bch',
    'maturity_timestamp',
    'funding_txid',
    'settlement_txid',
    'tx_fee_bch',
  ],
  async match(ctx, chain) {
    const rows: Row[] = [];
    const row = (event: string, contract: AnyHedgeSpend, address: string, fields: Partial<Row>): Row => ({
      txid: ctx.txid,
      height: ctx.height,
      timestamp: isoTime(ctx.timestamp),
      wallet_name: ctx.wallets.join('+'),
      event,
      version: contract.version,
      contract_address: address,
      side: side(contract, ctx),
      bch_delta: bch(ctx.walletDelta.satoshis),
      settlement_type: null,
      short_payout_bch: null,
      long_payout_bch: null,
      maturity_timestamp: isoTime(contract.maturityTimestamp),
      funding_txid: null,
      settlement_txid: null,
      tx_fee_bch: null,
      ...fields,
    });

    // Settlement: an input spends a contract.
    for (const input of ctx.inputs) {
      const contract = parseAnyHedgeSpend(ctx.tx.inputs[input.index]!.unlockingBytecode);
      if (!contract || !input.prevout) continue;
      // Maturation and liquidation pay the short side at output 0 and the long side at output 1.
      const regular = contract.settlementType !== 'mutual';
      rows.push(
        row('settlement', contract, cashAddress(input.prevout.lockingBytecode), {
          settlement_type: contract.settlementType,
          short_payout_bch: regular ? bch(ctx.outputs[0]?.valueSatoshis ?? null) : null,
          long_payout_bch: regular ? bch(ctx.outputs[1]?.valueSatoshis ?? null) : null,
          funding_txid: input.outpointTxid,
          settlement_txid: ctx.txid,
        }),
      );
    }

    // Funding: a wallet pays, together with others or alone, into a contract that was settled later.
    if (ctx.inputs.some((input) => input.prevout?.owner)) {
      for (const output of ctx.outputs) {
        if (output.owner || output.token || !isP2sh(output.lockingBytecode)) continue;
        const address = cashAddress(output.lockingBytecode);
        const settlement = await chain.memo<Settlement>(`anyhedge-funding.${ctx.txid}-${output.index}`, () =>
          findSettlement(ctx.txid, output.index, address, chain),
        );
        if (!settlement?.anyHedge) continue;
        const settling = await chain.transaction(settlement.txid!);
        const contract = parseAnyHedgeSpend(settling.inputs[settlement.input!]!.unlockingBytecode);
        if (!contract) continue;
        rows.push(
          row('funding', contract, address, {
            funding_txid: ctx.txid,
            settlement_txid: settlement.txid!,
            tx_fee_bch: bch(ctx.fee),
          }),
        );
      }
    }
    return rows;
  },
};
