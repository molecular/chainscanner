import { readFile } from 'node:fs/promises';
import { walletTypes } from './derive.ts';
import type { XpubEntry } from './types.ts';

const REQUIRED = ['xpub', 'wallet_name', 'type'] as const;

export function parseXpubsCsv(text: string): XpubEntry[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  const header = lines.shift()?.split(',').map((c) => c.trim());
  if (!header) throw new Error('xpubs file is empty');
  const col = Object.fromEntries(REQUIRED.map((name) => [name, header.indexOf(name)]));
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
    return entry;
  });
}

export async function loadXpubs(path: string): Promise<XpubEntry[]> {
  return parseXpubsCsv(await readFile(path, 'utf8'));
}
