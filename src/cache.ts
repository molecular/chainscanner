import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * On-disk cache of raw transactions (by txid), block headers (by height) and results
 * that patterns derived from them (by key). Transactions are content-addressed, so
 * they never go stale; the caller decides which headers are buried deep enough to
 * keep and which results can never change.
 */
export class Cache {
  private readonly txDir: string;
  private readonly headerDir: string;
  private readonly memoDir: string;
  private readonly walletDir: string;

  private constructor(dir: string) {
    this.txDir = join(dir, 'tx');
    this.headerDir = join(dir, 'headers');
    this.memoDir = join(dir, 'memo');
    this.walletDir = join(dir, 'wallets');
  }

  static async open(dir: string): Promise<Cache> {
    const cache = new Cache(dir);
    await mkdir(cache.txDir, { recursive: true });
    await mkdir(cache.headerDir, { recursive: true });
    await mkdir(cache.memoDir, { recursive: true });
    await mkdir(cache.walletDir, { recursive: true });
    return cache;
  }

  getTx(txid: string): Promise<string | undefined> {
    return read(join(this.txDir, `${txid}.hex`));
  }

  putTx(txid: string, hex: string): Promise<void> {
    return write(join(this.txDir, `${txid}.hex`), hex);
  }

  async hasTx(txid: string): Promise<boolean> {
    try {
      await access(join(this.txDir, `${txid}.hex`));
      return true;
    } catch {
      return false;
    }
  }

  /** A stored result as JSON text. Keys must be usable as file names. */
  getMemo(key: string): Promise<string | undefined> {
    return read(join(this.memoDir, `${memoFile(key)}.json`));
  }

  putMemo(key: string, json: string): Promise<void> {
    return write(join(this.memoDir, `${memoFile(key)}.json`), json);
  }

  /** The addresses and histories of a frozen wallet as JSON text. Unlike a memo it is replaced on a refresh. */
  getWallet(key: string): Promise<string | undefined> {
    return read(join(this.walletDir, `${memoFile(key)}.json`));
  }

  putWallet(key: string, json: string): Promise<void> {
    return write(join(this.walletDir, `${memoFile(key)}.json`), json);
  }

  getHeader(height: number): Promise<string | undefined> {
    return read(join(this.headerDir, `${height}.hex`));
  }

  putHeader(height: number, hex: string): Promise<void> {
    return write(join(this.headerDir, `${height}.hex`), hex);
  }
}

function memoFile(key: string): string {
  if (!/^[\w.-]+$/.test(key)) throw new Error(`Invalid cache key: ${key}`);
  return key;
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
