import {
  fetchBlockHeaderFromBlockHeight,
  fetchCurrentChainTip,
  fetchHistory,
  fetchTransaction,
  fetchTransactionBlockHeight,
  fetchUnspentTransactionOutputs,
  initializeElectrumClient,
} from '@electrum-cash/protocol';
import { ElectrumTcpSocket } from '@electrum-cash/tcp-socket';
import type { ServerConfig } from './types.ts';

export interface HistoryEntry {
  txid: string;
  /** Block height; 0 or negative while unconfirmed. */
  height: number;
}

export interface UnspentOutput {
  txid: string;
  vout: number;
  /** Block height; 0 or negative while unconfirmed. */
  height: number;
  /** Token category (hex) if the output holds tokens. */
  tokenCategory?: string;
}

/** The handful of server calls the scanner needs. */
export interface Electrum {
  /** Every transaction of the address, or only those from block `fromHeight` on (and unconfirmed ones). */
  history(address: string, fromHeight?: number): Promise<HistoryEntry[]>;
  unspent(address: string): Promise<UnspentOutput[]>;
  /** Raw transaction hex; the txid is verified against the returned data. */
  transaction(txid: string): Promise<string>;
  /** Block height of a transaction; 0 or negative while unconfirmed. */
  transactionHeight(txid: string): Promise<number>;
  /** 80-byte block header as hex. */
  header(height: number): Promise<string>;
  tipHeight(): Promise<number>;
  disconnect(): Promise<void>;
}

export async function connect(server: ServerConfig): Promise<Electrum> {
  const socket = new ElectrumTcpSocket(server.host, { port: server.port, encrypted: server.encrypted });
  const client = await initializeElectrumClient('chainscanner', socket);
  // The client reports background connection problems as events; requests reject on their own.
  client.on('error', () => {});
  await client.connect();
  return {
    async history(address, fromHeight) {
      const entries = await fetchHistory(client, address);
      return entries
        .map((entry) => ({ txid: entry.tx_hash, height: entry.height }))
        .filter((entry) => fromHeight === undefined || entry.height <= 0 || entry.height >= fromHeight);
    },
    async unspent(address) {
      const entries = await fetchUnspentTransactionOutputs(client, address, true, true);
      return entries.map((entry) => ({
        txid: entry.tx_hash,
        vout: entry.tx_pos,
        height: entry.height,
        ...(entry.token_data ? { tokenCategory: entry.token_data.category } : {}),
      }));
    },
    transaction: (txid) => fetchTransaction(client, txid),
    transactionHeight: async (txid) => (await fetchTransactionBlockHeight(client, txid)) ?? 0,
    header: (height) => fetchBlockHeaderFromBlockHeight(client, height),
    tipHeight: async () => (await fetchCurrentChainTip(client)).height,
    async disconnect() {
      await client.disconnect();
    },
  };
}
