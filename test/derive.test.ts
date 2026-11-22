import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeHdPublicKey, deriveHdPublicNodeChild, encodeLockingBytecodeP2pkh, hash160 } from '@bitauth/libauth';
import { cashAddress, createDeriver } from '../src/derive.ts';
import { parseXpubsCsv } from '../src/xpubs.ts';

// BIP32 test vector 2: master xpub (m) and its first child (m/0).
const M = 'xpub661MyMwAqRbcFW31YEwpkMuc5THy2PSt5bDMsktWQcFF8syAmRUapSCGu8ED9W6oDMSgv6Zz8idoc4a6mr8BDzTJY47LJhkJ8UB7WEGuduB';
const M_0 = 'xpub69H7F5d8KSRgmmdJg2KhpAK8SR3DjMwAdkxj3ZuxV27CprR9LgpeyGmXUbC6wb7ERfvrnKZjXoUmmDznezpbZb7ap6r1D3tgFxHmwMkQTPH';

test("ec wallets derive receive addresses at 0/i and change at 1/i", () => {
  const deriver = createDeriver({ xpub: M, type: 'ec' });
  assert.deepEqual(deriver.chains, [0, 1]);

  // 0/3 of m must equal child 3 of the published m/0 key.
  const chain0 = decodeHdPublicKey(M_0);
  assert.ok(typeof chain0 !== 'string');
  const expected = cashAddress(encodeLockingBytecodeP2pkh(hash160(deriveHdPublicNodeChild(chain0.node, 3).publicKey)));
  const derived = deriver.derive(0, 3);
  assert.equal(derived.address, expected);
  assert.match(derived.address, /^bitcoincash:q/);
  assert.notEqual(deriver.derive(1, 3).address, derived.address);
  assert.notEqual(deriver.derive(0, 4).address, derived.address);
});

test('invalid xpub and unknown type are rejected', () => {
  assert.throws(() => createDeriver({ xpub: 'xpub-nonsense', type: 'ec' }), /invalid xpub/);
  assert.throws(() => createDeriver({ xpub: M, type: 'nope' }), /unknown wallet type/);
});

test('xpubs csv parsing', () => {
  assert.deepEqual(parseXpubsCsv(`wallet_name,type,xpub\r\n main , ec , ${M} \n\n`), [
    { xpub: M, walletName: 'main', type: 'ec' },
  ]);
  assert.throws(() => parseXpubsCsv(`xpub,wallet_name\n${M},main\n`), /missing column\(s\): type/);
  assert.throws(() => parseXpubsCsv(`xpub,wallet_name,type\n${M},main,trezor\n`), /row 2: unknown type 'trezor'/);
});
