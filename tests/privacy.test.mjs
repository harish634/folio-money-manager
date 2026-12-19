import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from '../store.js';
import {
  createKeyring, isSealed, openWithPassphrase, openWithRecoveryCode, seal, unseal, withPassphrase
} from '../vault.js';
import { descriptions, device, entry, fakeFirebase, hidden, signedIn } from './fakes.mjs';

const passphrase = 'correct horse battery staple';

test('a keyring opens with its passphrase or recovery key, and nothing else', async () => {
  const { keyring, dataKey, recoveryCode } = await createKeyring(passphrase);
  assert.match(recoveryCode, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  const envelope = await seal(dataKey, { note: 'hello world' });
  assert.equal(isSealed(envelope), true);
  assert.equal(hidden('hello world', envelope), true);

  assert.deepEqual(await unseal(await openWithPassphrase(keyring, passphrase), envelope), { note: 'hello world' });
  const typedCode = recoveryCode.toLowerCase().replaceAll('-', ' ');
  assert.deepEqual(await unseal(await openWithRecoveryCode(keyring, typedCode), envelope), { note: 'hello world' });
  await assert.rejects(openWithPassphrase(keyring, 'wrong passphrase'), error => error.code === 'wrong-secret');
  await assert.rejects(openWithRecoveryCode(keyring, 'ABCD'), error => error.code === 'wrong-secret');

  // A new passphrase wraps the same data key, so existing entries still open.
  const changed = await withPassphrase(keyring, dataKey, 'a new passphrase');
  assert.deepEqual(await unseal(await openWithPassphrase(changed, 'a new passphrase'), envelope), { note: 'hello world' });
  await assert.rejects(openWithPassphrase(changed, passphrase), /Incorrect passphrase/);
});

// A phone that synced unencrypted, then turned on the lock.
async function lockedPhone() {
  const backend = fakeFirebase();
  const store = memoryStore();
  const phone = await signedIn(backend, 'person-1', { store });
  await phone.ledger.save(entry({ description: 'Flat rent' }));
  await phone.ledger.sync();
  await phone.ledger.save(entry({ description: 'Weekly groceries' }));
  const recoveryCode = await phone.ledger.enableEncryption(passphrase);
  await phone.ledger.sync();
  return { backend, store, phone, recoveryCode };
}

test('turning on the lock encrypts entries on the device and in the account', async () => {
  const { backend, store, phone } = await lockedPhone();
  assert.equal(phone.ledger.account.encrypted, true);
  assert.deepEqual(descriptions(phone.ledger.account.history), ['Flat rent', 'Weekly groceries']);
  assert.equal(backend.payloads('person-1').length, 2);
  assert.equal(backend.payloads('person-1').every(isSealed), true);
  assert.equal(backend.keyring('person-1').id, JSON.parse(phone.ledger.prefs.read('keyring')).id);
  await phone.ledger.save(entry({ description: 'Morning coffee' }));
  assert.equal(hidden('Flat rent', phone.storage, await store.entries(), backend.payloads('person-1')), true);
  assert.equal(hidden('Morning coffee', phone.storage, await store.entries()), true);
  assert.equal((await store.entries('change:')).length, 1);
});

test('locking clears entries from memory until the passphrase is entered', async () => {
  const { phone, store } = await lockedPhone();
  await phone.ledger.save(entry({ description: 'Morning coffee' }));
  phone.ledger.lock();
  assert.equal(phone.ledger.account.history.length, 0);
  assert.equal(phone.ledger.pending().length, 0);
  await assert.rejects(phone.ledger.save(entry()), /Unlock Folio first/);
  await assert.rejects(phone.ledger.unlock('wrong passphrase'), /Incorrect passphrase/);

  // Reopen offline: everything is on the device, encrypted.
  const reopened = await device({ storage: phone.storage, store });
  assert.equal(reopened.ledger.account.history.length, 0);
  await reopened.ledger.unlock(passphrase);
  assert.deepEqual(descriptions(reopened.ledger.account.history), ['Flat rent', 'Weekly groceries']);
  assert.deepEqual(descriptions(reopened.ledger.pending()), ['Morning coffee']);
});

test('a second device opens the encrypted journal with the passphrase', async () => {
  const { backend, phone } = await lockedPhone();
  const tablet = await signedIn(backend);
  await tablet.ledger.save(entry({ description: 'Airport taxi' }));
  await assert.rejects(tablet.ledger.sync(), error => error.code === 'passphrase');
  assert.equal(tablet.ledger.account.joinable, true);
  await assert.rejects(tablet.ledger.joinWithPassphrase('wrong passphrase'), /Incorrect passphrase/);

  await tablet.ledger.joinWithPassphrase(passphrase);
  assert.equal(hidden('Airport taxi', tablet.storage, await tablet.store.entries()), true);
  await tablet.ledger.sync();
  assert.deepEqual(descriptions(tablet.ledger.account.history), ['Airport taxi', 'Flat rent', 'Weekly groceries']);
  assert.equal(backend.payloads('person-1').every(isSealed), true);

  phone.use();
  await phone.ledger.sync();
  assert.deepEqual(descriptions(phone.ledger.account.history), ['Airport taxi', 'Flat rent', 'Weekly groceries']);
});

test('the recovery key sets a new passphrase that reaches other devices', async () => {
  const { backend, phone, recoveryCode } = await lockedPhone();
  const tablet = await signedIn(backend);
  await assert.rejects(tablet.ledger.sync());
  await tablet.ledger.joinWithPassphrase(passphrase);

  phone.use();
  phone.ledger.lock();
  await assert.rejects(phone.ledger.recoverWithCode('0000-0000-0000-0000-0000-0000-0000-0000', 'new passphrase'), /does not open/);
  await phone.ledger.recoverWithCode(recoveryCode, 'new passphrase');
  assert.deepEqual(descriptions(phone.ledger.account.history), ['Flat rent', 'Weekly groceries']);
  await phone.ledger.sync();

  tablet.use();
  await tablet.ledger.sync();
  tablet.ledger.lock();
  await assert.rejects(tablet.ledger.unlock(passphrase), /Incorrect passphrase/);
  await tablet.ledger.unlock('new passphrase');
});

test('turning off the lock decrypts the account, and other devices follow', async () => {
  const { backend, phone } = await lockedPhone();
  const tablet = await signedIn(backend);
  await assert.rejects(tablet.ledger.sync());
  await tablet.ledger.joinWithPassphrase(passphrase);
  await tablet.ledger.sync();
  await tablet.ledger.save(entry({ description: 'Airport taxi' }));

  phone.use();
  await assert.rejects(phone.ledger.disableEncryption('wrong passphrase'), /Incorrect passphrase/);
  await phone.ledger.disableEncryption(passphrase);
  assert.equal(phone.ledger.account.encrypted, false);
  assert.equal(backend.payloads('person-1').some(isSealed), false);
  assert.equal(backend.keyring('person-1').disabled, true);

  tablet.use();
  await tablet.ledger.sync();
  assert.equal(tablet.ledger.account.encrypted, false);
  assert.deepEqual(descriptions(tablet.ledger.account.history), ['Airport taxi', 'Flat rent', 'Weekly groceries']);
  assert.equal(backend.payloads('person-1').some(isSealed), false);
});

test('a device locked with a different passphrase must turn its lock off to join', async () => {
  const { backend } = await lockedPhone();
  const laptop = await device({ backend });
  await laptop.ledger.enableEncryption('another passphrase');
  await laptop.ledger.save(entry({ description: 'Laptop entry' }));

  // The laptop signs in to the same account later.
  await laptop.ledger.signIn('google:person-1');
  await assert.rejects(laptop.ledger.sync(), error => error.code === 'conflict');
  await laptop.ledger.disableEncryption('another passphrase');
  assert.equal(laptop.ledger.account.encrypted, false);
  assert.equal(backend.keyring('person-1').disabled, undefined);
  await assert.rejects(laptop.ledger.sync(), error => error.code === 'passphrase');
  await laptop.ledger.joinWithPassphrase(passphrase);
  await laptop.ledger.sync();
  assert.deepEqual(descriptions(laptop.ledger.account.history), ['Flat rent', 'Laptop entry', 'Weekly groceries']);
});

test('importing into a locked journal stores the entries encrypted', async () => {
  const { phone } = await lockedPhone();
  const backup = JSON.stringify([{ description: 'Imported rent', type: 'expense', amount: 100, currency: 'INR', date: '2026-11-01', category: 'Home & bills' }]);
  assert.equal((await phone.ledger.importBackup(backup)).added, 1);
  assert.equal(hidden('Imported rent', phone.storage, await phone.store.entries()), true);
});

test('an encrypted change kept in localStorage by an earlier version moves to IndexedDB while locked', async () => {
  const { phone, store } = await lockedPhone();
  await phone.ledger.save(entry({ description: 'Older version coffee' }));
  // Put the change where earlier versions kept it.
  const [[key, sealed]] = await store.entries('change:');
  await store.write([], [key]);
  phone.ledger.prefs.write('operation:' + key.slice('change:'.length), JSON.stringify(sealed));

  const reopened = await device({ storage: phone.storage, store });
  assert.equal(Object.keys(phone.storage).some(name => name.includes(':operation:')), false);
  assert.deepEqual(await store.entries('change:'), [[key, sealed]]);
  assert.equal(hidden('Older version coffee', phone.storage, await store.entries()), true);
  await reopened.ledger.unlock(passphrase);
  assert.deepEqual(descriptions(reopened.ledger.pending()), ['Older version coffee']);
});
