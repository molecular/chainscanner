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

/**
 * Where a funded output was spent; stored in the cache, so plain JSON. Only the place is
 * remembered, not whether it is an AnyHedge settlement: that is judged on every scan, so
 * a contract version the scanner learns later is recognised without clearing the cache.
 */
interface Spend {
  /** Absent for an address with a long history, which is not looked through. */
  txid?: string;
  /** Index of the spending input in that transaction. */
  input?: number;
}

/**
 * Where the output `txid:vout` was spent, if it has been. Found through the history of
 * its address.
 */
async function findSpend(txid: string, vout: number, address: string, chain: ChainAccess): Promise<Spend | undefined> {
  const history = await chain.addressHistory(address);
  if (history.length > MAX_CONTRACT_HISTORY) return {};
  for (const candidate of history) {
    if (candidate === txid) continue;
    const tx = await chain.transaction(candidate);
    const input = tx.inputs.findIndex((spent) => binToHex(spent.outpointTransactionHash) === txid && spent.outpointIndex === vout);
    if (input >= 0) return { txid: candidate, input };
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
        const settlement = await chain.memo<Spend>(`anyhedge-spend.${ctx.txid}-${output.index}`, () =>
          findSpend(ctx.txid, output.index, address, chain),
        );
        if (settlement?.txid === undefined) continue;
        const settling = await chain.transaction(settlement.txid);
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
