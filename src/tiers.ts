import type { ChainAccess, Pattern, Row, TxContext } from './types.ts';

/** Patterns grouped by tier, lowest tier first. */
export function groupTiers(patterns: readonly Pattern[]): Pattern[][] {
  const numbers = [...new Set(patterns.map((pattern) => pattern.tier ?? 0))].sort((a, b) => a - b);
  return numbers.map((tier) => patterns.filter((pattern) => (pattern.tier ?? 0) === tier));
}

/**
 * Run a transaction through the tiers: all patterns of a tier see it, and the next
 * tier only if none of them returned a row. Rows are appended to `rows` by pattern name.
 */
export async function matchTiers(
  tiers: readonly Pattern[][],
  ctx: TxContext,
  chain: ChainAccess,
  rows: Map<string, Row[]>,
): Promise<void> {
  for (const tier of tiers) {
    let matched = false;
    for (const pattern of tier) {
      const found = await pattern.match(ctx, chain);
      rows.get(pattern.name)!.push(...found);
      matched ||= found.length > 0;
    }
    if (matched) return;
  }
}

/** Apply `onlyUnclaimed`: drop rows whose txid is in a row of any other pattern. */
export function dropClaimed(patterns: readonly Pattern[], rows: Map<string, Row[]>): void {
  for (const pattern of patterns.filter((candidate) => candidate.onlyUnclaimed)) {
    const claimed = new Set(
      patterns.filter((other) => other !== pattern).flatMap((other) => rows.get(other.name)!.map((row) => row.txid)),
    );
    rows.set(
      pattern.name,
      rows.get(pattern.name)!.filter((row) => !claimed.has(row.txid!)),
    );
  }
}
