import type { ChainAccess, Pattern, Row, TxContext } from './types.ts';

/** Patterns grouped by tier, lowest tier first. Observers come first, as a group of their own. */
export function groupTiers(patterns: readonly Pattern[]): Pattern[][] {
  const observers = patterns.filter((pattern) => pattern.observer);
  const others = patterns.filter((pattern) => !pattern.observer);
  const numbers = [...new Set(others.map((pattern) => pattern.tier ?? 0))].sort((a, b) => a - b);
  const tiers = numbers.map((tier) => others.filter((pattern) => (pattern.tier ?? 0) === tier));
  return observers.length > 0 ? [observers, ...tiers] : tiers;
}

/**
 * Run a transaction through the tiers: all patterns of a tier see it, and the next
 * tier only if none of them returned a row (rows of observers do not count). Rows are
 * appended to `rows` by pattern name.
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
      matched ||= found.length > 0 && !pattern.observer;
    }
    if (matched) return;
  }
}

/** Apply `onlyUnclaimed`: drop rows whose txid is in a row of any other pattern. */
export function dropClaimed(patterns: readonly Pattern[], rows: Map<string, Row[]>): void {
  for (const pattern of patterns.filter((candidate) => candidate.onlyUnclaimed)) {
    const claimed = new Set(
      patterns
        .filter((other) => other !== pattern && !other.observer)
        .flatMap((other) => rows.get(other.name)!.map((row) => row.txid)),
    );
    rows.set(
      pattern.name,
      rows.get(pattern.name)!.filter((row) => !claimed.has(row.txid!)),
    );
  }
}

/**
 * Drop the rows of what happened from `cutoff` (unix seconds) on, or is unconfirmed.
 * Needed on top of leaving out the wallets' own later transactions: patterns also
 * report what others did to a contract since.
 */
export function dropFromCutoff(rows: Map<string, Row[]>, cutoff: number): void {
  for (const [name, patternRows] of rows) {
    rows.set(
      name,
      patternRows.filter((row) => typeof row.timestamp === 'string' && Date.parse(row.timestamp) < cutoff * 1000),
    );
  }
}
