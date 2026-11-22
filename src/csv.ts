import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Cell, Row } from './types.ts';

function cell(value: Cell | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(columns: readonly string[], rows: readonly Row[]): string {
  const lines = [columns.map(cell).join(',')];
  for (const row of rows) lines.push(columns.map((c) => cell(row[c])).join(','));
  return lines.join('\n') + '\n';
}

export async function writeCsv(dir: string, name: string, columns: readonly string[], rows: readonly Row[]): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${name}.csv`);
  await writeFile(path, toCsv(columns, rows));
  return path;
}
