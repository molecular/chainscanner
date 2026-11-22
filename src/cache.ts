import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * On-disk cache of raw transactions (by txid) and block headers (by height).
 * Transactions are content-addressed, so they never go stale; the caller decides
 * which headers are buried deep enough to keep.
 */
export class Cache {
  private readonly txDir: string;
  private readonly headerDir: string;

  private constructor(dir: string) {
    this.txDir = join(dir, 'tx');
    this.headerDir = join(dir, 'headers');
  }

  static async open(dir: string): Promise<Cache> {
    const cache = new Cache(dir);
    await mkdir(cache.txDir, { recursive: true });
    await mkdir(cache.headerDir, { recursive: true });
    return cache;
  }

  getTx(txid: string): Promise<string | undefined> {
    return read(join(this.txDir, `${txid}.hex`));
  }

  putTx(txid: string, hex: string): Promise<void> {
    return write(join(this.txDir, `${txid}.hex`), hex);
  }

  getHeader(height: number): Promise<string | undefined> {
    return read(join(this.headerDir, `${height}.hex`));
  }

  putHeader(height: number, hex: string): Promise<void> {
    return write(join(this.headerDir, `${height}.hex`), hex);
  }
}

async function read(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Write via a temp file so an interrupted run never leaves a truncated entry. */
async function write(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}
