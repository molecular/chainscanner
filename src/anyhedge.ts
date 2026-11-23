import { binToHex, decodeAuthenticationInstructions } from '@bitauth/libauth';

/**
 * AnyHedge: two parties, short and long, fund a contract that pays both out according
 * to an oracle price at maturity, or earlier on liquidation or by mutual agreement.
 *
 * A contract is recognised when it is spent: the redeem script revealed by the input
 * is the contract's constructor parameters followed by the compiled contract code.
 * Code and parameter order per version come from the artifacts in the npm package
 * `@generalprotocols/anyhedge-contracts` (bytecode assembled to hex, constructor
 * inputs in reverse order, which is how they are pushed).
 *
 * Versions before v0.11 keep the payout scripts out of the redeem script and are not
 * recognised here.
 */
interface ContractVersion {
  name: string;
  code: string;
  /** Constructor parameters in the order they appear in the redeem script. */
  parameters: readonly string[];
}

const VERSIONS: readonly ContractVersion[] = [
  {
    name: 'v0.11',
    code:
      '5c79009c637b695c7a7cad5b7a7cad6d6d6d6d6d51675c7a519dc3519d5f7a5f795779bb5d7a5d79577abb5c79587f77547f7581' +
      '7600a0695c79587f77547f75818c9d5c7a547f75815b799f695b795c7f77817600a0695979a35879a45c7a547f7581765c7aa269' +
      '5b7aa2785a7a8b5b7aa5919b6902220276587a537a96a47c577a527994a4c4529d00cc7b9d00cd557a8851cc9d51cd547a877777' +
      '7768',
    parameters: [
      'maturityTimestamp',
      'startTimestamp',
      'highLiquidationPrice',
      'lowLiquidationPrice',
      'payoutSats',
      'nominalUnitsXSatsPerBch',
      'oraclePublicKey',
      'longLockScript',
      'shortLockScript',
      'enableMutualRedemption',
      'longMutualRedeemPublicKey',
      'shortMutualRedeemPublicKey',
    ],
  },
  {
    name: 'v0.12',
    code:
      '5d79009c637b695d7a7cad5c7a7cad6d6d6d6d6d7551675d7a519dc3519d607a60795779bb5e7a5e79577abb5d79587f77547f75' +
      '817600a0695d79587f77547f75818c9d5d7a547f75815c799f695c795c7f77817600a0695a79a35979a45d7a547f7581765d7aa2' +
      '695c7aa2785b7a8b5c7aa5919b6902340576587a537a96587a94a47c577a527994a4c4529d00cc7b9d00cd557a8851cc9d51cd54' +
      '7a8777777768',
    parameters: [
      'maturityTimestamp',
      'startTimestamp',
      'highLiquidationPrice',
      'lowLiquidationPrice',
      'payoutSats',
      'satsForNominalUnitsAtHighLiquidation',
      'nominalUnitsXSatsPerBch',
      'oraclePublicKey',
      'longLockScript',
      'shortLockScript',
      'enableMutualRedemption',
      'longMutualRedeemPublicKey',
      'shortMutualRedeemPublicKey',
    ],
  },
];

type Instruction = ReturnType<typeof decodeAuthenticationInstructions>[number];

/** The bytes an instruction puts on the stack, for pushes and the small-number opcodes. */
function pushed(instruction: Instruction): Uint8Array | undefined {
  if ('data' in instruction) return instruction.data as Uint8Array;
  const { opcode } = instruction;
  if (opcode === 0x00) return new Uint8Array();
  if (opcode >= 0x51 && opcode <= 0x60) return Uint8Array.of(opcode - 0x50);
  return undefined;
}

/** A non-negative script number (little-endian, top bit of the last byte is the sign). */
const scriptNumber = (bytes: Uint8Array): bigint =>
  bytes.reduceRight((value, byte, i) => (value << 8n) | BigInt(i === bytes.length - 1 ? byte & 0x7f : byte), 0n);

export interface AnyHedgeSpend {
  version: string;
  /** How the contract ended. */
  settlementType: 'maturation' | 'liquidation' | 'mutual';
  /** Locking bytecode (hex) the short and the long side are paid to. */
  shortLockScript: string;
  longLockScript: string;
  /** Public keys (hex) of the two sides, used for mutual redemption. */
  shortPublicKey: string;
  longPublicKey: string;
  /** Total paid out to both sides at maturity or liquidation. */
  payoutSats: bigint;
  /** Unix seconds. */
  startTimestamp: number;
  maturityTimestamp: number;
}

/** What an input's unlocking bytecode says about the AnyHedge contract it spends, if it spends one. */
export function parseAnyHedgeSpend(unlockingBytecode: Uint8Array): AnyHedgeSpend | undefined {
  const args = decodeAuthenticationInstructions(unlockingBytecode);
  const last = args.at(-1);
  const script = last && 'data' in last ? (last.data as Uint8Array) : undefined;
  if (!script) return undefined;
  const redeemHex = binToHex(script);
  for (const version of VERSIONS) {
    if (!redeemHex.endsWith(version.code)) continue;
    const head = decodeAuthenticationInstructions(script.subarray(0, script.length - version.code.length / 2));
    const values = head.map(pushed);
    if (values.length !== version.parameters.length || values.some((value) => value === undefined)) continue;
    const parameter = (name: string) => values[version.parameters.indexOf(name)]!;
    const maturityTimestamp = Number(scriptNumber(parameter('maturityTimestamp')));

    // Arguments in front of the redeem script end with the function: 0 mutualRedeem, 1 payout.
    const selector = args.length >= 2 ? pushed(args.at(-2)!) : undefined;
    let settlementType: AnyHedgeSpend['settlementType'] = 'mutual';
    if (selector?.[0] === 1) {
      // payout(settlementMessage, settlementSignature, previousMessage, previousSignature), pushed in reverse.
      // The oracle message starts with its timestamp; at or after maturity it is a regular settlement.
      const settlementMessage = args.length >= 3 ? pushed(args.at(-3)!) : undefined;
      if (!settlementMessage || settlementMessage.length < 4) return undefined;
      const messageTimestamp = Number(scriptNumber(settlementMessage.subarray(0, 4)));
      settlementType = messageTimestamp >= maturityTimestamp ? 'maturation' : 'liquidation';
    }
    return {
      version: version.name,
      settlementType,
      shortLockScript: binToHex(parameter('shortLockScript')),
      longLockScript: binToHex(parameter('longLockScript')),
      shortPublicKey: binToHex(parameter('shortMutualRedeemPublicKey')),
      longPublicKey: binToHex(parameter('longMutualRedeemPublicKey')),
      payoutSats: scriptNumber(parameter('payoutSats')),
      startTimestamp: Number(scriptNumber(parameter('startTimestamp'))),
      maturityTimestamp,
    };
  }
  return undefined;
}
