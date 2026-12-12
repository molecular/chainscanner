import type { Output, TransactionBCH } from '@bitauth/libauth';
import type { UnspentOutput } from './electrum.ts';

export interface ServerConfig {
  host: string;
  port: number;
  /** true = TLS over TCP (Fulcrum "ssl" port), false = plain TCP. */
  encrypted: boolean;
}

export interface Config {
  server: ServerConfig;
  xpubsFile: string;
  outDir: string;
  cacheDir: string;
  gapLimit: number;
  concurrency: number;
  /**
   * Only report what happened before this moment: transactions in blocks with an
   * earlier timestamp. A date (`2026-01-01`, taken as 00:00 UTC) or a date and time
   * with an offset (`2026-01-01T00:00:00+01:00`). Unset: everything, also unconfirmed.
   */
  cutoffDate?: string;
}

export interface XpubEntry {
  /** The xpub; for type `electrum_old` the master public key, for type `address` a single address. */
  xpub: string;
  walletName: string;
  /** Wallet type, selects the derivation scheme (see derive.ts). */
  type: string;
  /** Gap limit for this wallet, if higher than the one of the config. */
  gapLimit?: number;
  /** A wallet that is not in use any more: its addresses and their histories are kept from one scan to the next. */
  frozen?: boolean;
}

/** An address of one of the scanned wallets. */
export interface Owner {
  wallet: string;
  chain: number;
  index: number;
  address: string;
}

export interface TxOutput {
  index: number;
  valueSatoshis: bigint;
  lockingBytecode: Uint8Array;
  token?: Output['token'];
  /** Set when the output pays to an address of a scanned wallet. */
  owner?: Owner;
}

export interface TxInput {
  index: number;
  outpointTxid: string;
  outpointIndex: number;
  /** The output being spent; undefined for coinbase inputs or when not resolved. */
  prevout?: TxOutput;
}

/** Everything a pattern gets to look at for one transaction. */
export interface TxContext {
  txid: string;
  /** Block height, or null while unconfirmed. */
  height: number | null;
  /** Block time in unix seconds, or null while unconfirmed. */
  timestamp: number | null;
  tx: TransactionBCH;
  inputs: TxInput[];
  outputs: TxOutput[];
  /** Null when not every prevout is known. */
  fee: bigint | null;
  /** Names of the scanned wallets that own an input or output, sorted. */
  wallets: string[];
  /** Net change for the scanned wallets (received minus spent). */
  walletDelta: {
    satoshis: bigint;
    /** Fungible token amounts by category (hex). */
    tokens: Map<string, bigint>;
  };
}

export type Cell = string | number | bigint | null;
export type Row = Record<string, Cell>;

/** Lets a pattern look beyond the transaction at hand, e.g. to follow a chain of spends. */
export interface ChainAccess {
  /** Any transaction by txid (cached on disk). */
  transaction(txid: string): Promise<TransactionBCH>;
  /** The block a transaction is in (height, time in unix seconds), or null while unconfirmed. */
  block(txid: string): Promise<{ height: number; timestamp: number } | null>;
  /**
   * Txids of every transaction that pays to or spends from the address, oldest first;
   * with `fromHeight` only those from that block on, and unconfirmed ones.
   */
  addressHistory(address: string, fromHeight?: number): Promise<string[]>;
  /** The unspent outputs at the address right now. */
  unspent(address: string): Promise<UnspentOutput[]>;
  /**
   * Download the given transactions into the cache, many at a time. Worth calling
   * before reading a long chain of transactions one after the other.
   */
  prefetch(txids: readonly string[]): Promise<void>;
  /**
   * The stored result for `key`, or else the result of `compute`, which is then
   * stored on disk for good if it is not undefined. Only for results that can never
   * change, i.e. that follow from transaction contents alone. `key` must consist of
   * letters, digits, `_`, `-` and `.`; values must survive JSON.
   */
  memo<T>(key: string, compute: () => Promise<T | undefined>): Promise<T | undefined>;
  warn(message: string): void;
}

export interface Pattern {
  /** Also the name of the CSV file. */
  name: string;
  /**
   * Patterns of a tier only see transactions for which no pattern of a lower tier
   * returned a row. 0 (the default): patterns that recognise a contract or a marker.
   * 1: patterns that go by the shape of a transaction alone. 2: generic ones such as
   * plain transfers. 3: the list of what is left.
   */
  tier?: number;
  /**
   * Drop rows whose `txid` ends up in a row of any other pattern. For the list of
   * what is left: some patterns report a transaction only later, from another one.
   */
  onlyUnclaimed?: boolean;
  /**
   * Sees every transaction, whatever other patterns make of it, and its rows account
   * for nothing: they neither keep later tiers from seeing a transaction nor remove it
   * from an `onlyUnclaimed` pattern. For side information about transactions.
   */
  observer?: boolean;
  columns: readonly string[];
  /** Rows to emit for this transaction; empty when it does not match. */
  match(ctx: TxContext, chain: ChainAccess): Row[] | Promise<Row[]>;
  /**
   * Called once after the last transaction, for what cannot be told from a wallet's
   * own transactions, e.g. what others did to a contract since. Gets the rows of all
   * patterns so far; the rows it returns are added to this pattern's.
   */
  finish?(rows: ReadonlyMap<string, readonly Row[]>, chain: ChainAccess): Row[] | Promise<Row[]>;
}
