import {
  binToHex,
  decodeAuthenticationInstructions,
  encodeLockingBytecodeP2sh32,
  hash256,
  hexToBin,
  utf8ToBin,
} from '@bitauth/libauth';

/**
 * Constant-product pool contracts of the Cauldron family. A pool is a P2SH32 output
 * of a script of this shape, in which only the owner's public key hash (and, for
 * some exchanges, the trade fee) differs between pools:
 *
 *   OP_DEPTH OP_IF
 *     OP_DUP OP_HASH160 <owner pkh> OP_EQUALVERIFY OP_CHECKSIG   -- owner withdraws
 *   OP_ELSE
 *     ...constant product check...                                -- anyone trades
 *   OP_ENDIF
 *
 * A trade spends the pool with only the script itself on the stack and must recreate
 * the pool at the output with the same index as the input. A withdrawal spends it
 * with `<signature> <public key>` in front, like a P2PKH output, and takes all of it.
 * A pool is announced by an `OP_RETURN <marker> <owner pkh>` output in the
 * transaction that creates it.
 */
export interface PoolContract {
  /** Short lower-case name of the exchange; prefix of its CSV files. */
  name: string;
  /** Text of the first OP_RETURN push in a pool creation. */
  marker: string;
  /** Every script (hex) a pool of this owner can have. */
  scripts(ownerPkh: string): string[];
  /** The owner's public key hash (hex) if `script` (hex) is a pool script of this contract. */
  scriptOwner(script: string): string | undefined;
}

const PKH = '([0-9a-f]{40})';
const OWNER_BRANCH_HEAD = '746376a914';

export const cauldron: PoolContract = (() => {
  const tail = '88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0d095c0c6c0cc9490539502e80396c0cc7c94c0d3957ca268';
  const pattern = new RegExp(`^${OWNER_BRANCH_HEAD}${PKH}${tail}$`);
  return {
    name: 'cauldron',
    marker: 'SUMMON',
    scripts: (ownerPkh) => [OWNER_BRANCH_HEAD + ownerPkh + tail],
    scriptOwner: (script) => pattern.exec(script)?.[1],
  };
})();

/**
 * Guanaco: the Cauldron contract with a trade fee that differs per pool and a share
 * of it paid to the exchange. The fee is `|BCH moved| * multiplier / divisor`, written
 * into the script as `[<multiplier> OP_MUL] <divisor> OP_DIV`. Seen so far: 1/10000,
 * 5/10000 and 3/1000. A pool's address cannot be told from its owner alone, so
 * creations are matched against every fee in the grid below.
 */
export const guanaco: PoolContract = (() => {
  const beforeFee = '88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0cc9490';
  const afterFee =
    '765a96c48cc09476cc5279a269cd1976a914748e3dffdc1ab726e8d7d8d381e56034871fe62388ac8894c0c6c0d095c0cc527994c0d395a17768';
  // No multiplier, or OP_2..OP_16 followed by OP_MUL.
  const multipliers = ['', ...Array.from({ length: 15 }, (_, i) => `${(0x52 + i).toString(16)}95`)];
  // 100, 1000, 10000, 100000 as script number pushes, each followed by OP_DIV.
  const divisors = ['0164', '02e803', '021027', '03a08601'].map((push) => `${push}96`);
  const fees = multipliers.flatMap((multiplier) => divisors.map((divisor) => multiplier + divisor));
  const pattern = new RegExp(`^${OWNER_BRANCH_HEAD}${PKH}${beforeFee}(?:${fees.join('|')})${afterFee}$`);
  return {
    name: 'guanaco',
    marker: 'GUANAC',
    scripts: (ownerPkh) => fees.map((fee) => OWNER_BRANCH_HEAD + ownerPkh + beforeFee + fee + afterFee),
    scriptOwner: (script) => pattern.exec(script)?.[1],
  };
})();

/** Locking bytecode of the pool with the given script (hex). */
export function poolLockingBytecode(script: string): Uint8Array {
  return encodeLockingBytecodeP2sh32(hash256(hexToBin(script)));
}

function pushes(bytecode: Uint8Array): Uint8Array[] {
  return decodeAuthenticationInstructions(bytecode).map((instruction) =>
    'data' in instruction ? instruction.data : new Uint8Array(),
  );
}

export interface PoolSpend {
  kind: 'trade' | 'withdrawal';
  ownerPkh: string;
  /** The pool's script (hex), as revealed by the input. */
  script: string;
}

/** Classify an input's unlocking bytecode, if it spends a pool of the contract. */
export function parsePoolSpend(contract: PoolContract, unlockingBytecode: Uint8Array): PoolSpend | undefined {
  const items = pushes(unlockingBytecode);
  if (items.length !== 1 && items.length !== 3) return undefined;
  const script = binToHex(items.at(-1)!);
  const ownerPkh = contract.scriptOwner(script);
  if (ownerPkh === undefined) return undefined;
  return { kind: items.length === 1 ? 'trade' : 'withdrawal', ownerPkh, script };
}

const OP_RETURN = 0x6a;

/** Owner public key hash (hex) announced by an `OP_RETURN <marker> <pkh>` output, if present. */
export function announcedOwner(
  contract: PoolContract,
  outputs: readonly { lockingBytecode: Uint8Array }[],
): string | undefined {
  const expected = binToHex(utf8ToBin(contract.marker));
  for (const { lockingBytecode } of outputs) {
    if (lockingBytecode[0] !== OP_RETURN) continue;
    const [marker, owner] = pushes(lockingBytecode.subarray(1));
    if (marker && binToHex(marker) === expected && owner?.length === 20) return binToHex(owner);
  }
  return undefined;
}
