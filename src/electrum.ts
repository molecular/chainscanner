import {
  fetchBlockHeaderFromBlockHeight,
  fetchCurrentChainTip,
  fetchHistory,
  fetchTransaction,
  fetchTransactionBlockHeight,
  initializeElectrumClient,
} from '@electrum-cash/protocol';
import { ElectrumTcpSocket } from '@electrum-cash/tcp-socket';
import type { ServerConfig } from './types.ts';

export interface HistoryEntry {
  txid: string;
  /** Block height; 0 or negative while unconfirmed. */
  height: number;
}

/** The handful of server calls the scanner needs. */
export interface Electrum {
  history(address: string): Promise<HistoryEntry[]>;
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
    async history(address) {
      const entries = await fetchHistory(client, address);
      return entries.map((entry) => ({ txid: entry.tx_hash, height: entry.height }));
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
