import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binToHex, hexToBin } from '@bitauth/libauth';
import type { Output, TransactionBCH } from '@bitauth/libauth';
import { buildContext } from '../src/context.ts';
import { FUNDME_CATEGORY, campaign, pledgeReceipt } from '../src/protocols/fundme.ts';
import { fundMe } from '../src/patterns/index.ts';
import type { ChainAccess, Owner } from '../src/types.ts';

// A made-up campaign: goal 20 BCH, ends at block 900000, id 7, three pledges so far.
const le = (value: number, bytes: number) => binToHex(Uint8Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** i) % 256));
const campaignCommitment = (pledges: number, id = 7) => le(2000000000, 6) + '5e'.repeat(20) + le(900000, 4) + '00' + le(pledges, 4) + le(id, 4) + '00';
const receiptCommitment = (sats: number, pledgeId: number, id = 7) => le(sats, 27) + le(900000, 4) + le(pledgeId, 4) + le(id, 4) + '00';
const nft = (commitment: string, capability: 'none' | 'mutable' | 'minting', category = FUNDME_CATEGORY): Output['token'] => ({
  category: hexToBin(category),
  amount: 0n,
  nft: { capability, commitment: hexToBin(commitment) },
});
const CONTRACT = hexToBin(`aa20${'c0'.repeat(32)}87`);
const CANCEL = hexToBin(`aa20${'ca'.repeat(32)}87`);
const WALLET = hexToBin(`76a914${'77'.repeat(20)}88ac`);
const owners = new Map<string, Owner>([[binToHex(WALLET), { wallet: 'w', chain: 0, index: 0, address: 'a' }]]);
const out = (sats: bigint, lockingBytecode: Uint8Array, token?: Output['token']): Output => ({
  lockingBytecode,
  valueSatoshis: sats,
  ...(token ? { token } : {}),
});
const input = (txid: string, vout: number) => ({
  outpointTransactionHash: hexToBin(txid),
  outpointIndex: vout,
  sequenceNumber: 0,
  unlockingBytecode: new Uint8Array(),
});
const tx = (inputs: TransactionBCH['inputs'], outputs: Output[]): TransactionBCH => ({ version: 2, locktime: 0, inputs, outputs });
const block = { height: 890000, timestamp: 1740000000 };
const warnings: string[] = [];
const chain = { warn: (message: string) => warnings.push(message) } as unknown as ChainAccess;
const PREVIOUS = 'a0'.repeat(32);
const PLEDGE = 'b1'.repeat(32);
const REFUND = 'c2'.repeat(32);
const previous = tx([], [out(300001000n, CONTRACT, nft(campaignCommitment(3), 'minting')), out(500000000n, WALLET)]);
const pledging = tx(
  [input(PREVIOUS, 0), input(PREVIOUS, 1)],
  [out(400001000n, CONTRACT, nft(campaignCommitment(4), 'minting')), out(1000n, WALLET, nft(receiptCommitment(100000000, 4), 'none')), out(399998000n, WALLET)],
);
const context = (txid: string, transaction: TransactionBCH, parents: Record<string, TransactionBCH>) =>
  buildContext(txid, transaction, block, new Map(Object.entries(parents)), owners);

test('commitments: campaign and receipt', () => {
  assert.deepEqual(campaign(pledging.outputs[0]), { id: 7, goalSats: 2000000000n, endHeight: 900000, pledges: 4 });
  assert.deepEqual(pledgeReceipt(pledging.outputs[1]), { campaignId: 7, pledgeId: 4, sats: 100000000n, endHeight: 900000 });
  assert.equal(campaign(pledging.outputs[1]), undefined);
  assert.equal(pledgeReceipt(pledging.outputs[0]), undefined);
  assert.equal(campaign({ token: nft(campaignCommitment(4), 'minting', 'c4'.repeat(32)) }), undefined);
  assert.equal(pledgeReceipt({ token: nft('00', 'none') }), undefined);
});

test('pledge: the wallet pays into the campaign and gets a receipt', async () => {
  const rows = await fundMe.match(context(PLEDGE, pledging, { [PREVIOUS]: previous }), chain);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!), [...fundMe.columns]);
  const { txid, height, timestamp, ...rest } = rows[0]!;
  assert.deepEqual(rest, {
    wallet_name: 'w',
    event: 'pledge',
    campaign_id: 7,
    pledge_id: 4,
    bch: '1.00000000',
    campaign_goal_bch: '20.00000000',
    campaign_end_height: 900000,
    bch_delta: '-1.00001000',
    tx_fee_bch: '0.00001000',
  });
});

test('refund: the wallet hands in the receipt and gets the pledge back', async () => {
  const helper = tx([], [out(1000n, CANCEL, nft('00'.repeat(35) + 'ff'.repeat(5), 'minting'))]);
  const refunding = tx(
    [input('d3'.repeat(32), 0), input(PLEDGE, 0), input(PLEDGE, 1)],
    [out(1000n, CANCEL, nft('00'.repeat(35) + 'ff'.repeat(5), 'minting')), out(300001000n, CONTRACT, nft(campaignCommitment(4), 'minting')), out(99999000n, WALLET)],
  );
  const rows = await fundMe.match(context(REFUND, refunding, { [PLEDGE]: pledging, ['d3'.repeat(32)]: helper }), chain);
  assert.equal(rows.length, 1);
  const { event, campaign_id, pledge_id, bch, bch_delta, tx_fee_bch } = rows[0]!;
  assert.deepEqual([event, campaign_id, pledge_id, bch, bch_delta, tx_fee_bch], ['refund', 7, 4, '1.00000000', '0.99998000', '0.00002000']);
});

test('amounts that do not add up are warned about, not guessed', async () => {
  warnings.length = 0;
  const odd = tx(
    [input(PREVIOUS, 0), input(PREVIOUS, 1)],
    [out(350001000n, CONTRACT, nft(campaignCommitment(4), 'minting')), out(1000n, WALLET, nft(receiptCommitment(100000000, 4), 'none')), out(449998000n, WALLET)],
  );
  assert.deepEqual(await fundMe.match(context(PLEDGE, odd, { [PREVIOUS]: previous }), chain), []);
  assert.equal(warnings.length, 1);
  // Just holding or moving a receipt is not an event.
  const moving = tx([input(PLEDGE, 1), input(PLEDGE, 2)], [out(1000n, WALLET, nft(receiptCommitment(100000000, 4), 'none')), out(399997000n, WALLET)]);
  assert.deepEqual(await fundMe.match(context(REFUND, moving, { [PLEDGE]: pledging }), chain), []);
  assert.equal(warnings.length, 1);
});
