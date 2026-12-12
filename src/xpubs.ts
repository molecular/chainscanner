import { readFile } from 'node:fs/promises';
import { walletTypes } from './derive.ts';
import type { XpubEntry } from './types.ts';

const REQUIRED = ['xpub', 'wallet_name', 'type'] as const;

export function parseXpubsCsv(text: string): XpubEntry[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  const header = lines.shift()?.split(',').map((c) => c.trim());
  if (!header) throw new Error('xpubs file is empty');
  const col = Object.fromEntries(REQUIRED.map((name) => [name, header.indexOf(name)]));
  // Optional column: the gap limit of a wallet, empty for the default of the config.
  const gapLimitColumn = header.indexOf('gap_limit');
  // Optional column: true for a wallet that is not in use any more (see the scanner).
  const frozenColumn = header.indexOf('frozen');
  const missing = REQUIRED.filter((name) => col[name] === -1);
  if (missing.length > 0) {
    throw new Error(`xpubs file is missing column(s): ${missing.join(', ')} (expected ${REQUIRED.join(',')})`);
  }
  return lines.map((line, i) => {
    const cells = line.split(',').map((c) => c.trim());
    const entry: XpubEntry = {
      xpub: cells[col.xpub!] ?? '',
      walletName: cells[col.wallet_name!] ?? '',
      type: cells[col.type!] ?? '',
    };
    const where = `xpubs file, row ${i + 2}`;
    if (!entry.xpub) throw new Error(`${where}: xpub is empty`);
    if (!entry.walletName) throw new Error(`${where}: wallet_name is empty`);
    if (!walletTypes.includes(entry.type)) {
      throw new Error(`${where}: unknown type '${entry.type}' (known: ${walletTypes.join(', ')})`);
    }
    const gapLimit = gapLimitColumn === -1 ? '' : (cells[gapLimitColumn] ?? '');
    if (gapLimit !== '') {
      if (!/^[1-9]\d*$/.test(gapLimit)) throw new Error(`${where}: gap_limit '${gapLimit}' is not a positive whole number`);
      entry.gapLimit = Number(gapLimit);
    }
    const frozen = frozenColumn === -1 ? '' : (cells[frozenColumn] ?? '');
    if (frozen !== '' && frozen !== 'true' && frozen !== 'false') throw new Error(`${where}: frozen '${frozen}' is not true, false or empty`);
    if (frozen === 'true') entry.frozen = true;
    return entry;
  });
}

export async function loadXpubs(path: string): Promise<XpubEntry[]> {
  return parseXpubsCsv(await readFile(path, 'utf8'));
}
