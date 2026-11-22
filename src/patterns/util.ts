/** Unix seconds as ISO-8601 UTC, or null. */
export const isoTime = (timestamp: number | null): string | null =>
  timestamp === null ? null : new Date(timestamp * 1000).toISOString();

/** Satoshis as a BCH amount with 8 decimals, e.g. 123456789n -> "1.23456789". Exact, no floats. */
export function bch(satoshis: bigint | null): string | null {
  if (satoshis === null) return null;
  const abs = satoshis < 0n ? -satoshis : satoshis;
  const text = `${abs / 100000000n}.${String(abs % 100000000n).padStart(8, '0')}`;
  return satoshis < 0n ? `-${text}` : text;
}
