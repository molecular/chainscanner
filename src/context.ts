import { binToHex, decodeTransactionBCH, hexToBin } from '@bitauth/libauth';
import type { TransactionBCH } from '@bitauth/libauth';
import type { Owner, TxContext, TxInput, TxOutput } from './types.ts';

export function decodeTx(hex: string): TransactionBCH {
  const tx = decodeTransactionBCH(hexToBin(hex));
  if (typeof tx === 'string') throw new Error(`cannot decode transaction: ${tx}`);
  return tx;
}

const COINBASE_TXID = '00'.repeat(32);

function outputs(tx: TransactionBCH, owners: ReadonlyMap<string, Owner>): TxOutput[] {
  return tx.outputs.map((output, index) => ({
    index,
    valueSatoshis: output.valueSatoshis,
    lockingBytecode: output.lockingBytecode,
    token: output.token,
    owner: owners.get(binToHex(output.lockingBytecode)),
  }));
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
  const outs = outputs(tx, owners);
  const ins: TxInput[] = tx.inputs.map((input, index) => {
    const outpointTxid = binToHex(input.outpointTransactionHash);
    const parent = parents.get(outpointTxid);
    const prevout = parent ? outputs(parent, owners)[input.outpointIndex] : undefined;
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
      const category = binToHex(output.token.category);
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
