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
 * v0.10 (2020/21) is recognised too. It keeps the payout scripts out of the redeem script: a payout
 * names them as arguments, a mutual redemption only the two public keys. It counts in block heights,
 * not timestamps. Older versions are not recognised.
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

/** v0.10: the compiled code and the constructor parameters in the order they appear in the redeem script. */
const V0_10_CODE =
  '5a79009c635b795d797ea9885c7a5b7aad5b7a5b7aad6d6d6d6d6d51675a7a519d5a79547f7701207f01207f7701247f82012894' +
  '7f7701207f757b7baa887b5c795e797e5f797ea98801117a0111795f7abb5d7a5e7a6e7c828c7f755e7aa87bbbad5c79547f7776' +
  '01247f77527f75815e7a547f75817b547f75817800a0697c5a79a35979a47804ff64cd1d9f6978b175785c7a5d798ba5697c5b7a' +
  '9f637659798b5b79a591696778519d685479789657797c54807e81557a527997577a827754527982779478a3007880537a54807e' +
  '817b7b94537a7c7f778196935479a3547a789402220258805857798277945779547a5279807e5279855a7a7e577a547a537a807e' +
  '7b85577a7e537a7b7b7eaa886d6d5168';
const V0_10_PARAMETERS = [
  'maturityHeight',
  'earliestLiquidationHeight',
  'highLiquidationPrice',
  'lowLiquidationPrice',
  'lowTruncatedZeroes',
  'highLowDeltaTruncatedZeroes',
  'payoutSats_LowTrunc',
  'hedgeUnitsXSatsPerBch_HighTrunc',
  'payoutDataHash',
  'mutualRedemptionDataHash',
] as const;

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
  /** Locking bytecode (hex) the short and the long side are paid to. Empty when not known (v0.10, mutual). */
  shortLockScript: string;
  longLockScript: string;
  /** Public keys (hex) of the two sides, used for mutual redemption. Empty when not known (v0.10, payout). */
  shortPublicKey: string;
  longPublicKey: string;
  /** Total paid out to both sides at maturity or liquidation. */
  payoutSats: bigint;
  /** Unix seconds; null for v0.10, which counts in block heights. */
  startTimestamp: number | null;
  maturityTimestamp: number | null;
}

/** A v0.10 spend: `args` are the pushes in front of the redeem script, `values` its constructor parameters. */
function parseV0_10(args: Instruction[], values: Uint8Array[]): AnyHedgeSpend | undefined {
  const parameter = (name: (typeof V0_10_PARAMETERS)[number]) => values[V0_10_PARAMETERS.indexOf(name)]!;
  const argument = (fromEnd: number) => (args.length >= fromEnd ? pushed(args.at(-fromEnd)!) : undefined);
  const base = {
    version: 'v0.10',
    // The amount is stored without its trailing zero bytes.
    payoutSats: scriptNumber(parameter('payoutSats_LowTrunc')) << BigInt(8 * parameter('lowTruncatedZeroes').length),
    startTimestamp: null,
    maturityTimestamp: null,
  };
  if (argument(1)?.[0] !== 1) {
    // mutualRedeem(hedgePublicKey, longPublicKey, hedgeSignature, longSignature), pushed in reverse.
    const [shortKey, longKey] = [argument(2), argument(3)];
    if (shortKey?.length !== 33 || longKey?.length !== 33) return undefined;
    return { ...base, settlementType: 'mutual', shortLockScript: '', longLockScript: '', shortPublicKey: binToHex(shortKey), longPublicKey: binToHex(longKey) };
  }
  // payout(hedgeLockScript, longLockScript, oraclePublicKey, preimageSignature, preimagePublicKey, oracleMessage, oracleSignature),
  // pushed in reverse, with the signing preimage of the transaction between them and the function number.
  // The lock scripts come with a leading length byte, as they are written in an output.
  const [shortLock, longLock, message] = [argument(3), argument(4), argument(8)];
  if (!shortLock || !longLock || shortLock.length < 2 || longLock.length < 2 || message?.length !== 50) return undefined;
  // The oracle message is price(4) + block height(4) + ...; from the maturity height on it is a regular settlement.
  const messageHeight = scriptNumber(message.subarray(4, 8));
  return {
    ...base,
    settlementType: messageHeight >= scriptNumber(parameter('maturityHeight')) ? 'maturation' : 'liquidation',
    shortLockScript: binToHex(shortLock.subarray(1)),
    longLockScript: binToHex(longLock.subarray(1)),
    shortPublicKey: '',
    longPublicKey: '',
  };
}

/** What an input's unlocking bytecode says about the AnyHedge contract it spends, if it spends one. */
export function parseAnyHedgeSpend(unlockingBytecode: Uint8Array): AnyHedgeSpend | undefined {
  const args = decodeAuthenticationInstructions(unlockingBytecode);
  const last = args.at(-1);
  const script = last && 'data' in last ? (last.data as Uint8Array) : undefined;
  if (!script) return undefined;
  const redeemHex = binToHex(script);
  if (redeemHex.endsWith(V0_10_CODE)) {
    const values = decodeAuthenticationInstructions(script.subarray(0, script.length - V0_10_CODE.length / 2)).map(pushed);
    if (values.length !== V0_10_PARAMETERS.length || values.some((value) => value === undefined)) return undefined;
    return parseV0_10(args.slice(0, -1), values as Uint8Array[]);
  }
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
