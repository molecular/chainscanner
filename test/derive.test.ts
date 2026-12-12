import assert from 'node:assert/strict';
import { test } from 'node:test';
import { base58AddressToLockingBytecode, base58ToBin, binToBase58, sha256, decodeHdPublicKey, deriveHdPublicNodeChild, encodeLockingBytecodeP2pkh, hash160, lockingBytecodeToBase58Address } from '@bitauth/libauth';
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
  // An optional gap_limit column: a number for this wallet, empty for the default of the config.
  assert.deepEqual(parseXpubsCsv(`xpub,wallet_name,type,gap_limit\n${M},busy,ec,100\n${M_0},quiet,ec,\n`), [
    { xpub: M, walletName: 'busy', type: 'ec', gapLimit: 100 },
    { xpub: M_0, walletName: 'quiet', type: 'ec' },
  ]);
  // An optional frozen column: true, false or empty.
  assert.deepEqual(
    parseXpubsCsv(`xpub,wallet_name,type,gap_limit,frozen\n${M},old,ec,,true\n${M_0},live,ec,,false\n${M_0},live2,ec,,\n`).map((entry) => entry.frozen),
    [true, undefined, undefined],
  );
  assert.throws(() => parseXpubsCsv(`xpub,wallet_name,type,frozen\n${M},main,ec,yes\n`), /row 2: frozen/);
  for (const bad of ['0', '-5', '2.5', 'many']) {
    assert.throws(() => parseXpubsCsv(`xpub,wallet_name,type,gap_limit\n${M},main,ec,${bad}\n`), /row 2: gap_limit/, bad);
  }
});

test('address wallets are one address, given as CashAddress with or without prefix or as legacy address', () => {
  // Made-up address: the hash is 20 times a1.
  const withPrefix = 'bitcoincash:qzs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5y2hnh7c8y';
  const deriver = createDeriver({ xpub: withPrefix, type: 'address' });
  assert.deepEqual(deriver.chains, [0]);
  assert.equal(deriver.count, 1);
  const derived = deriver.derive(0, 0);
  assert.equal(derived.address, withPrefix);
  assert.deepEqual(derived.lockingBytecode, encodeLockingBytecodeP2pkh(new Uint8Array(20).fill(0xa1)));

  assert.equal(createDeriver({ xpub: withPrefix.split(':')[1]!, type: 'address' }).derive(0, 0).address, withPrefix);
  const legacy = lockingBytecodeToBase58Address(derived.lockingBytecode, 'mainnet');
  assert.ok(typeof legacy === 'string' && legacy.startsWith('1'));
  assert.equal(createDeriver({ xpub: legacy, type: 'address' }).derive(0, 0).address, withPrefix);

  assert.throws(() => createDeriver({ xpub: 'nonsense', type: 'address' }), /invalid address/);
  assert.throws(() => createDeriver({ xpub: M, type: 'address' }), /invalid address/);
});

test('electrum_old wallets derive from the old master public key', () => {
  // Test vector of Electrum's own tests (old seed "powerful random nobody notice nothing important anyway look away hidden message over").
  const mpk = 'e9d4b7866dd1e91c862aebf62a49548c7dbf7bcc6e4b7b8c9da820c7737968df9c09d5a3e271dc814a29981f81b3faaf2737b551ef5dcc6189cf0f8252c442b3';
  const deriver = createDeriver({ xpub: mpk, type: 'electrum_old' });
  assert.deepEqual(deriver.chains, [0, 1]);
  const locking = (legacy: string) => {
    const decoded = base58AddressToLockingBytecode(legacy);
    assert.ok(typeof decoded !== 'string');
    return decoded.bytecode;
  };
  assert.deepEqual(deriver.derive(0, 0).lockingBytecode, locking('1FJEEB8ihPMbzs2SkLmr37dHyRFzakqUmo'));
  assert.deepEqual(deriver.derive(1, 0).lockingBytecode, locking('1KRW8pH6HFHZh889VDq6fEKvmrsmApwNfe'));
  assert.match(deriver.derive(0, 0).address, /^bitcoincash:q/);

  assert.throws(() => createDeriver({ xpub: M, type: 'electrum_old' }), /invalid master public key/);
  assert.throws(() => createDeriver({ xpub: '00'.repeat(64), type: 'electrum_old' }).derive(0, 0), /invalid master public key/);
});

test('an xpub that claims depth zero but names a parent or child index is accepted', () => {
  // The master key of the test vector with a child index of 0x80000000 written into it, as some wallets export account keys.
  const bytes = base58ToBin(M);
  assert.ok(typeof bytes !== 'string');
  const payload = bytes.slice(0, 78);
  payload[9] = 0x80;
  const odd = binToBase58(Uint8Array.from([...payload, ...sha256.hash(sha256.hash(payload)).slice(0, 4)]));
  assert.notEqual(odd, M);
  assert.equal(createDeriver({ xpub: odd, type: 'ec' }).derive(0, 3).address, createDeriver({ xpub: M, type: 'ec' }).derive(0, 3).address);
  // A damaged key is still refused.
  assert.throws(() => createDeriver({ xpub: `${odd.slice(0, -1)}${odd.endsWith('1') ? '2' : '1'}`, type: 'ec' }), /invalid xpub/);
});
