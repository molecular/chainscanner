import {
  binToHex,
  decodeAuthenticationInstructions,
  encodeLockingBytecodeP2sh32,
  hash256,
  hexToBin,
  utf8ToBin,
} from '@bitauth/libauth';

/**
 * The Cauldron pool contract. A pool is a P2SH32 output of this script, which is
 * identical for all pools apart from the owner's public key hash:
 *
 *   OP_DEPTH OP_IF
 *     OP_DUP OP_HASH160 <owner pkh> OP_EQUALVERIFY OP_CHECKSIG   -- owner withdraws
 *   OP_ELSE
 *     ...constant product check...                                -- anyone trades
 *   OP_ENDIF
 *
 * A trade spends the pool with only the script itself on the stack and must recreate
 * the pool at the output with the same index as the input. A withdrawal spends it
 * with `<signature> <public key>` in front, like a P2PKH output.
 */
const SCRIPT_HEAD = '746376a914';
const SCRIPT_TAIL = '88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0d095c0c6c0cc9490539502e80396c0cc7c94c0d3957ca268';
const PKH_HEX_LENGTH = 40;

const OP_RETURN = 0x6a;
const SUMMON = binToHex(utf8ToBin('SUMMON'));

export function poolScript(ownerPkh: string): Uint8Array {
  return hexToBin(SCRIPT_HEAD + ownerPkh + SCRIPT_TAIL);
}

/** Locking bytecode of the pools owned by the given public key hash (hex). */
export function poolLockingBytecode(ownerPkh: string): Uint8Array {
  return encodeLockingBytecodeP2sh32(hash256(poolScript(ownerPkh)));
}

/** The owner's public key hash (hex) if `script` is a Cauldron pool script. */
function poolScriptOwner(script: Uint8Array): string | undefined {
  const hex = binToHex(script);
  const isPool =
    hex.length === SCRIPT_HEAD.length + PKH_HEX_LENGTH + SCRIPT_TAIL.length &&
    hex.startsWith(SCRIPT_HEAD) &&
    hex.endsWith(SCRIPT_TAIL);
  return isPool ? hex.slice(SCRIPT_HEAD.length, SCRIPT_HEAD.length + PKH_HEX_LENGTH) : undefined;
}

function pushes(bytecode: Uint8Array): Uint8Array[] {
  return decodeAuthenticationInstructions(bytecode).map((instruction) =>
    'data' in instruction ? instruction.data : new Uint8Array(),
  );
}

export interface PoolSpend {
  kind: 'trade' | 'withdrawal';
  ownerPkh: string;
}

/** Classify an input's unlocking bytecode, if it spends a Cauldron pool. */
export function parsePoolSpend(unlockingBytecode: Uint8Array): PoolSpend | undefined {
  const items = pushes(unlockingBytecode);
  const ownerPkh = items.length > 0 ? poolScriptOwner(items.at(-1)!) : undefined;
  if (ownerPkh === undefined) return undefined;
  if (items.length === 1) return { kind: 'trade', ownerPkh };
  if (items.length === 3) return { kind: 'withdrawal', ownerPkh };
  return undefined;
}

/** Owner public key hash (hex) announced by an `OP_RETURN "SUMMON" <pkh>` output, if present. */
export function summonedOwner(outputs: readonly { lockingBytecode: Uint8Array }[]): string | undefined {
  for (const { lockingBytecode } of outputs) {
    if (lockingBytecode[0] !== OP_RETURN) continue;
    const [marker, owner] = pushes(lockingBytecode.subarray(1));
    if (marker && binToHex(marker) === SUMMON && owner?.length === 20) return binToHex(owner);
  }
  return undefined;
}
