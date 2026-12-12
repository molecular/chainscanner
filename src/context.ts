import { decodeTransactionBCH } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import type { Owner, TxContext, TxInput, TxOutput } from './types.ts';

// Hex conversion through Buffer: this is done for every output looked at and every transaction read,
// and is many times faster than a conversion written in JavaScript.
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('hex');
function fromHex(hex: string): Uint8Array {
  const buffer = Buffer.from(hex, 'hex');
  if (buffer.length * 2 !== hex.length) throw new Error('cannot decode transaction: not hex');
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length);
}

export function decodeTx(hex: string): TransactionBCH {
  const tx = decodeTransactionBCH(fromHex(hex));
  if (typeof tx === 'string') throw new Error(`cannot decode transaction: ${tx}`);
  return tx;
}

const COINBASE_TXID = '00'.repeat(32);

/** Output `index` of `tx` with its owner, or undefined if there is no such output. */
function outputAt(tx: TransactionBCH, index: number, owners: ReadonlyMap<string, Owner>): TxOutput | undefined {
  const found = tx.outputs[index];
  if (!found) return undefined;
  return {
    index,
    valueSatoshis: found.valueSatoshis,
    lockingBytecode: found.lockingBytecode,
    token: found.token,
    owner: owners.get(toHex(found.lockingBytecode)),
  };
}

/**
 * Combine a transaction with the transactions it spends from and the wallet's
 * addresses into the view that patterns work on. No network access.
 *
 * @param parents - decoded transactions by txid; inputs whose parent is absent stay unresolved.
 * @param owners  - wallet addresses by locking bytecode (hex).
 */
export function buildContext(
  txid: string,
  tx: TransactionBCH,
  block: { height: number; timestamp: number } | null,
  parents: ReadonlyMap<string, TransactionBCH>,
  owners: ReadonlyMap<string, Owner>,
): TxContext {
  const outs = tx.outputs.map((_, index) => outputAt(tx, index, owners)!);
  const ins: TxInput[] = tx.inputs.map((input, index) => {
    const outpointTxid = toHex(input.outpointTransactionHash);
    const parent = parents.get(outpointTxid);
    // Only the output that is spent: a parent can have hundreds of others.
    const prevout = parent ? outputAt(parent, input.outpointIndex, owners) : undefined;
    return { index, outpointTxid, outpointIndex: input.outpointIndex, prevout };
  });

  const coinbase = ins.some((input) => input.outpointTxid === COINBASE_TXID);
  const resolved = ins.every((input) => input.prevout);
  const sum = (items: (TxOutput | undefined)[]) => items.reduce((total, item) => total + (item?.valueSatoshis ?? 0n), 0n);
  const fee = resolved && !coinbase ? sum(ins.map((input) => input.prevout)) - sum(outs) : null;

  const wallets = new Set<string>();
  let satoshis = 0n;
  const tokens = new Map<string, bigint>();
  const apply = (output: TxOutput | undefined, sign: 1n | -1n) => {
    if (!output?.owner) return;
    wallets.add(output.owner.wallet);
    satoshis += sign * output.valueSatoshis;
    if (output.token && output.token.amount !== 0n) {
      const category = toHex(output.token.category);
      tokens.set(category, (tokens.get(category) ?? 0n) + sign * output.token.amount);
    }
  };
  for (const input of ins) apply(input.prevout, -1n);
  for (const output of outs) apply(output, 1n);

  return {
    txid,
    height: block?.height ?? null,
    timestamp: block?.timestamp ?? null,
    tx,
    inputs: ins,
    outputs: outs,
    fee,
    wallets: [...wallets].sort(),
    walletDelta: { satoshis, tokens },
  };
}
