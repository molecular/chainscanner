import type { Pattern, Row } from '../types.ts';
import { isoTime } from './util.ts';

/**
 * Seconds between two steps where there is room: wide enough for a consumer to place
 * bookings a second before or after a transaction without touching its neighbours.
 */
export const SECONDS_PER_STEP = 10;

interface Listed {
  txid: string;
  wallets: string;
  step: number;
}

/**
 * The order of wallet transactions that share a block and build on each other.
 *
 * All transactions of a block carry the block's timestamp, so the timestamp does not
 * say which came first. Where one spends an output of another, the order is known:
 * `step` is the length of the longest such chain of scanned transactions of the same
 * block leading up to this one. `delta_seconds` is an offset to add to the block time
 * so that sorting by time gives the real order: `step` times SECONDS_PER_STEP, or
 * times fewer seconds where the next block with wallet transactions follows so
 * closely that the offsets would otherwise reach it.
 *
 * Only transactions with a step above 0 are listed; all others keep the block time.
 * Unconfirmed transactions are left out. Transactions must arrive in spending order,
 * as the scanner delivers them. The rows are produced at the end of the scan, when
 * the time of the following block is known.
 */
export function createBlockOrder(): Pattern {
  /** Per block with wallet transactions: its time and the transactions to list. */
  const blocks = new Map<number, { timestamp: number; listed: Listed[] }>();
  let height: number | null = null;
  let steps = new Map<string, number>();
  return {
    name: 'block-order',
    observer: true,
    columns: ['txid', 'height', 'timestamp', 'wallet_name', 'step', 'delta_seconds'],
    match(ctx) {
      if (ctx.height === null || ctx.timestamp === null) return [];
      if (ctx.height !== height) {
        height = ctx.height;
        steps = new Map();
      }
      const block = blocks.get(ctx.height) ?? { timestamp: ctx.timestamp, listed: [] };
      blocks.set(ctx.height, block);
      const parents = ctx.inputs.flatMap((input) => {
        const step = steps.get(input.outpointTxid);
        return step === undefined ? [] : [step];
      });
      const step = parents.length > 0 ? Math.max(...parents) + 1 : 0;
      steps.set(ctx.txid, step);
      if (step > 0) block.listed.push({ txid: ctx.txid, wallets: ctx.wallets.join('+'), step });
      return [];
    },
    finish(_rows, chain) {
      const heights = [...blocks.keys()].sort((a, b) => a - b);
      const rows: Row[] = [];
      heights.forEach((blockHeight, i) => {
        const { timestamp, listed } = blocks.get(blockHeight)!;
        if (listed.length === 0) return;
        const last = Math.max(...listed.map((entry) => entry.step));
        const next = heights[i + 1];
        // The last step has to stay at least a second before the next block.
        const room = next === undefined ? Infinity : Math.floor((blocks.get(next)!.timestamp - timestamp - 1) / last);
        const seconds = Math.min(SECONDS_PER_STEP, Math.max(1, room));
        if (room < 1) chain.warn(`block ${blockHeight}: the next block with wallet transactions is too close in time to keep the order of ${last} steps apart from it`);
        for (const entry of listed) {
          rows.push({
            txid: entry.txid,
            height: blockHeight,
            timestamp: isoTime(timestamp),
            wallet_name: entry.wallets,
            step: entry.step,
            delta_seconds: entry.step * seconds,
          });
        }
      });
      return rows;
    },
  };
}

export const blockOrder: Pattern = createBlockOrder();
