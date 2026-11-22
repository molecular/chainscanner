import type { Output, TransactionBCH } from '@bitauth/libauth';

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
}

export interface XpubEntry {
  xpub: string;
  walletName: string;
  /** Wallet type, selects the derivation scheme (see derive.ts). */
  type: string;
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
  warn(message: string): void;
}

export interface Pattern {
  /** Also the name of the CSV file. */
  name: string;
  columns: readonly string[];
  /** Rows to emit for this transaction; empty when it does not match. */
  match(ctx: TxContext, chain: ChainAccess): Row[] | Promise<Row[]>;
}
