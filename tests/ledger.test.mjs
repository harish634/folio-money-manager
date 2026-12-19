import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from '../store.js';
import { browserStorage, descriptions, device, entry, fakeFirebase, googleCredential, signedIn } from './fakes.mjs';

test('latest keeps the newest edit of each transaction', async () => {
  const { ledger } = await device();
  const rows = [
    { id: 'a', version: '1', updated: 1 }, { id: 'a', version: '2', updated: 5 },
    { id: 'b', version: '3', updated: 2 }, { id: 'a', version: '9', updated: 5 }
  ];
  assert.deepEqual(ledger.latest(rows).map(row => row.version).sort(), ['3', '9']);
});

test('save rejects invalid transactions', async () => {
  const { ledger } = await device();
  await assert.rejects(ledger.save(entry({ amount: 0 })), /Check the amount/);
  await assert.rejects(ledger.save(entry({ date: '1/12/2026' })), /Check the amount/);
  await assert.rejects(ledger.save(entry({ currency: 'XYZ' })), /Check the amount/);
  await assert.rejects(ledger.save(entry({ description: 'x'.repeat(101) })), /Check the amount/);
  await ledger.save(entry());
  assert.equal(ledger.pending().length, 1);
});

test('an edit is newer than the version it replaces, even if this clock is behind', async () => {
  const { ledger } = await device();
  const previous = { ...entry(), id: 'x', version: 'v', updated: Date.now() + 60_000 };
  await ledger.save(entry({ amount: 100 }), previous);
  const [row] = ledger.pending();
  assert.equal(row.id, 'x');
  assert.equal(row.updated, previous.updated + 1);
});

test('changes made without an account survive a restart', async () => {
  const first = await device();
  first.ledger.useGuestMode(true);
  await first.ledger.save(entry());
  const reopened = await device({ storage: first.storage, store: first.store });
  assert.equal(reopened.ledger.account.guest, true);
  assert.deepEqual(descriptions(reopened.ledger.pending()), ['Groceries']);
});

test('csv quotes text and blocks spreadsheet formulas', async () => {
  const { ledger } = await device();
  const text = ledger.csv([{ ...entry({ description: '=HYPERLINK("x")', note: 'say "hi"' }) }]);
  assert.match(text, /"'=HYPERLINK\(""x""\)"/);
  assert.match(text, /"say ""hi"""/);
  assert.match(text, /"1250\.50"/);
});

test('signing in keeps changes made before, and syncs them to the account', async () => {
  const backend = fakeFirebase();
  const phone = await device({ backend });
  phone.ledger.useGuestMode(true);
  await phone.ledger.save(entry({ description: 'Before sign-in' }));
  const user = await phone.ledger.signIn(googleCredential('person-1'));
  assert.equal(user.email, 'person-1@example.com');
  assert.equal(phone.ledger.account.guest, false);
  assert.equal(await phone.ledger.sync(), 'Synced to your account.');
  assert.equal(phone.ledger.pending().length, 0);
  assert.deepEqual(descriptions(backend.payloads('person-1')), ['Before sign-in']);

  const laptop = await signedIn(backend);
  await laptop.ledger.sync();
  assert.deepEqual(descriptions(laptop.ledger.account.history), ['Before sign-in']);
});

test('people only see their own journal', async () => {
  const backend = fakeFirebase();
  const alex = await signedIn(backend, 'alex');
  await alex.ledger.save(entry({ description: 'Alex rent' }));
  await alex.ledger.sync();
  const sam = await signedIn(backend, 'sam');
  await sam.ledger.save(entry({ description: 'Sam rent' }));
  await sam.ledger.sync();
  assert.deepEqual(descriptions(sam.ledger.account.history), ['Sam rent']);
  // Sam's sign-in can't read Alex's entries directly either.
  const response = await backend.fetch('https://firestore.googleapis.com/v1/projects/folio-test/databases/(default)/documents/users/alex:runQuery', {
    method: 'POST', headers: { Authorization: 'Bearer id:sam:1' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'entries' }], orderBy: [{ field: { fieldPath: '__name__' } }], limit: 10 } })
  });
  assert.equal(response.status, 403);
});

test('a reopened app shows the journal offline, then reads only new changes', async () => {
  const backend = fakeFirebase();
  const store = memoryStore();
  const phone = await signedIn(backend, 'person-1', { store });
  for (let index = 0; index < 20; index++) await phone.ledger.save(entry({ description: 'Item ' + index }));
  await phone.ledger.sync();
  await phone.ledger.save(entry({ description: 'Item 20' }));
  await phone.ledger.sync();
  await phone.ledger.sync();

  const offline = await device({ storage: phone.storage, store });
  assert.equal(offline.ledger.account.signedIn, true);
  assert.equal(offline.ledger.account.saved, true);
  assert.equal(offline.ledger.account.history.length, 21);

  const online = await device({ backend, storage: phone.storage, store });
  const before = backend.reads();
  await online.ledger.sync();
  // At most the entries written in the last read's millisecond are read again.
  assert.ok(backend.reads() - before <= 1, 'read ' + (backend.reads() - before));
  assert.equal(online.ledger.account.history.length, 21);
});

test('devices share edits, and the newest edit or deletion wins', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry({ description: 'Lunch' }));
  await phone.ledger.sync();

  const tablet = await signedIn(backend);
  await tablet.ledger.sync();
  await tablet.ledger.save(entry({ description: 'Team lunch' }), tablet.ledger.account.history[0]);
  await tablet.ledger.sync();

  phone.use();
  assert.equal(await phone.ledger.sync(), 'Your journal is up to date.');
  assert.deepEqual(descriptions(phone.ledger.account.history), ['Team lunch']);
  await phone.ledger.save({ deleted: true }, phone.ledger.account.history[0]);
  await phone.ledger.sync();

  tablet.use();
  await tablet.ledger.sync();
  assert.deepEqual(descriptions(tablet.ledger.account.history), []);
});

test('an older edit never replaces a newer one in the account', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry({ description: 'Original' }));
  await phone.ledger.sync();
  const original = phone.ledger.account.history[0];

  const tablet = await signedIn(backend);
  await tablet.ledger.sync();
  await tablet.ledger.save(entry({ description: 'Newer edit' }), { ...original, updated: original.updated + 10_000 });
  await tablet.ledger.sync();

  phone.use();
  await phone.ledger.save(entry({ description: 'Older edit' }), original);
  await phone.ledger.sync();
  assert.deepEqual(descriptions(backend.payloads('person-1')), ['Newer edit']);
  assert.equal(phone.ledger.pending().length, 0);
});

test('many entries are read across several pages', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  const rows = Array.from({ length: 650 }, (_, index) => ({ ...entry({ description: 'Item ' + index }), id: 'id-' + index, version: 'v-' + index, updated: 1000 + index }));
  await phone.ledger.importBackup(JSON.stringify(rows));
  await phone.ledger.sync();
  const laptop = await signedIn(backend);
  await laptop.ledger.sync();
  assert.equal(laptop.ledger.account.history.length, 650);
});

test('sync needs a sign-in and never opens Google sign-in by itself', async () => {
  const backend = fakeFirebase();
  const phone = await device({ backend });
  await phone.ledger.save(entry());
  await assert.rejects(phone.ledger.sync(), error => error.code === 'signed-out');
  assert.equal(backend.calls.length, 0);
  assert.equal(phone.ledger.pending().length, 1);
});

test('a failed upload keeps changes on the device', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry());
  globalThis.fetch = (url, options) => url.includes(':commit') ? Promise.resolve(new Response('{}', { status: 503 })) : backend.fetch(url, options);
  await assert.rejects(phone.ledger.sync(), /503/);
  assert.equal(phone.ledger.pending().length, 1);
  assert.equal(phone.ledger.account.busy, false);
});

test('a rejected sign-in token is renewed once and the sync carries on', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry({ description: 'Renewed' }));
  let rejected = 0;
  globalThis.fetch = (url, options) => url.includes('firestore') && !rejected++ ? Promise.resolve(new Response('{}', { status: 401 })) : backend.fetch(url, options);
  await phone.ledger.sync();
  assert.equal(backend.calls.filter(call => call.includes('securetoken')).length, 1);
  assert.deepEqual(descriptions(backend.payloads('person-1')), ['Renewed']);
  assert.equal(phone.ledger.pending().length, 0);
});

test('an ended sign-in keeps changes and asks to sign in again', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry({ description: 'Waiting' }));
  backend.users.delete('person-1');
  const reopened = await device({ backend, storage: phone.storage, store: phone.store });
  await assert.rejects(reopened.ledger.sync(), /Sign in again/);
  assert.equal(reopened.ledger.account.expired, true);
  assert.equal(reopened.ledger.account.signedIn, false);
  await assert.rejects(reopened.ledger.signIn(googleCredential('someone-else')), error => error.code === 'other-account');
  await reopened.ledger.signIn(googleCredential('person-1'));
  await reopened.ledger.sync();
  assert.deepEqual(descriptions(backend.payloads('person-1')), ['Waiting']);
});

test('signing out removes the journal from the device but keeps it in the account', async () => {
  const backend = fakeFirebase();
  const store = memoryStore();
  const phone = await signedIn(backend, 'person-1', { store });
  await phone.ledger.save(entry({ description: 'Kept in account' }));
  await phone.ledger.sync();
  await phone.ledger.signOut();
  assert.equal(phone.ledger.account.signedIn, false);
  assert.equal(phone.ledger.account.history.length, 0);
  assert.deepEqual(await store.entries(), []);
  assert.equal(Object.keys(phone.storage).filter(key => !key.endsWith(':theme')).length, 0);

  await phone.ledger.signIn(googleCredential('someone-else'));
  await phone.ledger.sync();
  assert.deepEqual(phone.ledger.account.history, []);
  await phone.ledger.signOut();
  await phone.ledger.signIn(googleCredential('person-1'));
  await phone.ledger.sync();
  assert.deepEqual(descriptions(phone.ledger.account.history), ['Kept in account']);
});

test('deleting the account removes every entry and the sign-in', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry());
  await phone.ledger.enableEncryption('correct horse battery staple');
  await phone.ledger.sync();
  assert.ok(backend.keyring('person-1'));
  await assert.rejects(phone.ledger.deleteAccount(googleCredential('someone-else')), /Choose the Google account/);
  await phone.ledger.deleteAccount(googleCredential('person-1'));
  assert.equal(backend.docs.size, 0);
  assert.equal(backend.users.has('person-1'), false);
  assert.equal(phone.ledger.account.signedIn, false);
  assert.equal(phone.ledger.account.encrypted, false);
});

test('a change is due when it has waited more than a day', async () => {
  const fresh = await device();
  await fresh.ledger.save(entry());
  assert.equal(fresh.ledger.account.due, false);
  const old = await device();
  old.ledger.prefs.write('operation:old', JSON.stringify({ ...entry(), id: 'old', version: 'old', updated: Date.now() - 2 * 86_400_000 }));
  await old.ledger.loadPending();
  assert.equal(old.ledger.account.due, true);
});

test('importing a JSON export adds new entries once and skips the rest', async () => {
  const backend = fakeFirebase();
  const source = await signedIn(backend);
  await source.ledger.save(entry({ description: 'Rent', amount: 1_500_000 }));
  await source.ledger.save(entry({ description: 'Salary', type: 'income', category: 'Salary' }));
  await source.ledger.sync();
  const backup = JSON.stringify({ schema: 1, transactions: [
    ...source.ledger.account.history,
    { description: 'Hand-written', type: 'expense', amount: 500, currency: 'INR', date: '2026-12-02', category: 'Other' },
    { description: 'Bad amount', type: 'expense', amount: -1, currency: 'INR', date: '2026-12-02', category: 'Other', note: '' },
    'not a transaction'
  ] });

  const target = await device();
  assert.deepEqual(await target.ledger.importBackup(backup), { added: 3, skipped: 0, invalid: 2 });
  assert.deepEqual(await target.ledger.importBackup(backup), { added: 1, skipped: 2, invalid: 2 });
  assert.deepEqual(descriptions(target.ledger.pending()), ['Hand-written', 'Hand-written', 'Rent', 'Salary']);
  await assert.rejects(target.ledger.importBackup('{"hello": 1}'), /not a Folio JSON export/);
  await assert.rejects(target.ledger.importBackup('not json'), /not a Folio JSON export/);
});

test('Drive history kept on the device by earlier versions moves into the account', async () => {
  const store = memoryStore();
  await store.write([
    ['meta', { owner: 'drive-permission-id' }],
    ['file:a', [{ ...entry({ description: 'Old rent' }), id: 'r', version: 'r1', updated: 1 }]],
    ['file:b', { schema: 1, records: [{ ...entry({ description: 'Old rent, edited' }), id: 'r', version: 'r2', updated: 2 }, { ...entry({ description: 'Old salary' }), id: 's', version: 's1', updated: 1 }] }]
  ]);
  const backend = fakeFirebase();
  const phone = await device({ backend, store });
  phone.ledger.prefs.write('owner', 'drive-permission-id');
  assert.equal(await phone.ledger.migrateLegacy(), 2);
  // The Drive copies are gone; the history waits to sync as two changes.
  assert.deepEqual((await store.entries()).map(([key]) => key.split(':')[0]), ['change', 'change']);
  assert.equal(phone.ledger.prefs.read('owner'), '');
  assert.equal(await phone.ledger.migrateLegacy(), 0);
  await phone.ledger.signIn(googleCredential('person-1'));
  await phone.ledger.sync();
  assert.deepEqual(descriptions(backend.payloads('person-1')), ['Old rent, edited', 'Old salary']);
});

test('history in Google Drive from earlier versions can be imported', async () => {
  const backend = fakeFirebase({ driveFiles: [
    { schema: 1, records: [{ ...entry({ description: 'Drive rent' }), id: 'r', version: 'r1', updated: 1 }] },
    { schema: 1, records: [{ ...entry({ description: 'Drive coffee' }), id: 'c', version: 'c1', updated: 1 }] }
  ] });
  const phone = await signedIn(backend);
  globalThis.document = { head: { append() {} }, createElement: () => ({}) };
  assert.deepEqual(await phone.ledger.importFromDrive(), { added: 2, skipped: 0, invalid: 0 });
  assert.deepEqual(descriptions(phone.ledger.pending()), ['Drive coffee', 'Drive rent']);
});

const changeKeys = async store => (await store.entries('change:')).map(([key]) => key);
const operationKeys = storage => Object.keys(storage).filter(key => key.includes(':operation:'));

test('unsynced changes are kept in IndexedDB, not localStorage, until they sync', async () => {
  const backend = fakeFirebase();
  const phone = await signedIn(backend);
  await phone.ledger.save(entry({ description: 'Bus fare' }));
  const [row] = phone.ledger.pending();
  assert.deepEqual(await changeKeys(phone.store), ['change:' + row.version]);
  assert.deepEqual(operationKeys(phone.storage), []);
  await phone.ledger.sync();
  assert.deepEqual(await changeKeys(phone.store), []);
  assert.deepEqual(phone.ledger.pending(), []);
});

test('changes that earlier versions kept in localStorage move to IndexedDB once', async () => {
  const storage = browserStorage();
  const store = memoryStore();
  const old = { ...entry({ description: 'From an older version' }), id: 'old', version: 'old-1', updated: 1 };
  const first = await device({ storage, store });
  first.ledger.prefs.write('operation:old-1', JSON.stringify(old));
  await first.ledger.loadPending();
  assert.deepEqual(descriptions(first.ledger.pending()), ['From an older version']);
  assert.deepEqual(operationKeys(storage), []);
  assert.deepEqual(await changeKeys(store), ['change:old-1']);
  const reopened = await device({ storage, store });
  assert.deepEqual(reopened.ledger.pending(), [old]);
});

test('without IndexedDB, changes stay in localStorage and survive a restart', async () => {
  const store = { ...memoryStore(), fallback: true };
  const first = await device({ store });
  first.ledger.useGuestMode(true);
  await first.ledger.save(entry({ description: 'No IndexedDB' }));
  assert.equal(operationKeys(first.storage).length, 1);
  const reopened = await device({ storage: first.storage, store: { ...memoryStore(), fallback: true } });
  assert.deepEqual(descriptions(reopened.ledger.pending()), ['No IndexedDB']);
});

test('if IndexedDB refuses a change, it is kept in localStorage instead', async () => {
  const backend = fakeFirebase();
  const working = memoryStore();
  const failing = { ...working, write: () => Promise.reject(new Error('QuotaExceededError')) };
  const phone = await signedIn(backend, 'person-1', { store: failing });
  await phone.ledger.save(entry({ description: 'Kept anyway' }));
  assert.equal(operationKeys(phone.storage).length, 1);
  // IndexedDB works again after a restart: the change moves there and still syncs.
  const reopened = await device({ backend, storage: phone.storage, store: working });
  assert.deepEqual(operationKeys(phone.storage), []);
  assert.equal((await changeKeys(working)).length, 1);
  await reopened.ledger.sync();
  assert.deepEqual(descriptions(backend.payloads('person-1')), ['Kept anyway']);
});
