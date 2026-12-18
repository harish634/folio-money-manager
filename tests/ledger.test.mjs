import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from '../store.js';

// Stand-ins for the browser: localStorage with enumerable keys, Google sign-in and Google Drive.
function browserStorage() {
  const storage = {};
  Object.defineProperties(storage, {
    getItem: { value: key => Object.hasOwn(storage, key) ? storage[key] : null },
    setItem: { value: (key, value) => { storage[key] = String(value); } },
    removeItem: { value: key => { delete storage[key]; } }
  });
  return storage;
}
globalThis.window = {
  google: {
    accounts: {
      oauth2: {
        initTokenClient: ({ callback }) => ({ requestAccessToken: () => callback({ access_token: 'test-token', expires_in: 3600 }) }),
        hasGrantedAllScopes: () => true
      }
    }
  }
};
function fakeDrive(account = 'account-1') {
  const files = new Map();
  const calls = [];
  const reply = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
  async function fetch(url, options = {}) {
    const { pathname } = new URL(url);
    const method = options.method ?? 'GET';
    calls.push(method + ' ' + pathname);
    if (pathname === '/drive/v3/about') return reply({ user: { permissionId: account, emailAddress: 'me@example.com' } });
    if (pathname === '/drive/v3/files' && method === 'GET') return reply({ files: [...files.keys()].map(id => ({ id })) });
    if (pathname === '/upload/drive/v3/files' && method === 'POST') {
      const id = 'file-' + crypto.randomUUID();
      files.set(id, options.body.split('\r\n')[7]);
      return reply({ id });
    }
    const id = decodeURIComponent(pathname.match(/^\/drive\/v3\/files\/(.+)$/)?.[1] ?? '');
    if (!files.has(id)) return reply({ error: 'not found' }, 404);
    if (method === 'DELETE') {
      files.delete(id);
      return reply(null, 204);
    }
    return new Response(files.get(id));
  }
  return { files, calls, fetch };
}
const offline = () => Promise.reject(new TypeError('Failed to fetch'));
// Each device loads its own copy of ledger.js, with its own browser storage.
let instances = 0;
async function device({ drive, storage = browserStorage(), store = memoryStore() } = {}) {
  const use = () => {
    globalThis.localStorage = storage;
    globalThis.fetch = drive?.fetch ?? offline;
  };
  use();
  const ledger = await import('../ledger.js?device=' + ++instances);
  ledger.useStore(store);
  ledger.prefs.write('client', 'test.apps.googleusercontent.com');
  return { ledger, storage, store, use };
}
const entry = (fields = {}) => ({
  type: 'expense', description: 'Groceries', amount: 125050, currency: 'INR', date: '2026-12-01', category: 'Food & groceries', note: '', ...fields
});
const descriptions = rows => rows.filter(row => !row.deleted).map(row => row.description).sort();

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
  assert.throws(() => ledger.save(entry({ amount: 0 })), /Check the amount/);
  assert.throws(() => ledger.save(entry({ date: '1/12/2026' })), /Check the amount/);
  assert.throws(() => ledger.save(entry({ currency: 'XYZ' })), /Check the amount/);
  ledger.save(entry());
  assert.equal(ledger.pending().length, 1);
});

test('an edit is newer than the version it replaces, even if this clock is behind', async () => {
  const { ledger } = await device();
  const previous = { ...entry(), id: 'x', version: 'v', updated: Date.now() + 60_000 };
  ledger.save(entry({ amount: 100 }), previous);
  const [row] = ledger.pending();
  assert.equal(row.id, 'x');
  assert.equal(row.updated, previous.updated + 1);
});

test('csv quotes text and blocks spreadsheet formulas', async () => {
  const { ledger } = await device();
  const text = ledger.csv([{ ...entry({ description: '=HYPERLINK("x")', note: 'say "hi"' }) }]);
  assert.match(text, /"'=HYPERLINK\(""x""\)"/);
  assert.match(text, /"say ""hi"""/);
  assert.match(text, /"1250\.50"/);
});

test('sync uploads pending changes and keeps the history on the device', async () => {
  const drive = fakeDrive();
  const store = memoryStore();
  const first = await device({ drive, store });
  first.ledger.save(entry());
  assert.equal(await first.ledger.sync('manual'), 'Synced to Google Drive.');
  assert.equal(first.ledger.pending().length, 0);
  assert.equal(drive.files.size, 1);

  // Reopen Folio offline: the synced entry still shows.
  const reopened = await device({ storage: first.storage, store });
  assert.equal(await reopened.ledger.restore(), true);
  assert.equal(reopened.ledger.drive.available, true);
  assert.deepEqual(descriptions(reopened.ledger.drive.archive), ['Groceries']);
});

test('a reopened app downloads only Drive files it does not have', async () => {
  const drive = fakeDrive();
  const store = memoryStore();
  const first = await device({ drive, store });
  first.ledger.save(entry());
  await first.ledger.sync('manual');
  first.ledger.save(entry({ description: 'Rent' }));
  await first.ledger.sync('manual');

  const reopened = await device({ drive, storage: first.storage, store });
  await reopened.ledger.restore();
  drive.calls.length = 0;
  await reopened.ledger.sync('history');
  assert.equal(drive.calls.filter(call => call.startsWith('GET /drive/v3/files/')).length, 0);
  assert.deepEqual(descriptions(reopened.ledger.drive.archive), ['Groceries', 'Rent']);
});

test('devices share edits, and the newest edit or deletion wins', async () => {
  const drive = fakeDrive();
  const phone = await device({ drive });
  phone.ledger.save(entry({ description: 'Lunch' }));
  await phone.ledger.sync('manual');

  const tablet = await device({ drive });
  await tablet.ledger.sync('history');
  tablet.ledger.save(entry({ description: 'Team lunch' }), tablet.ledger.drive.archive[0]);
  await tablet.ledger.sync('manual');

  phone.use();
  assert.equal(await phone.ledger.sync('manual'), 'Drive history is up to date.');
  assert.deepEqual(descriptions(phone.ledger.drive.archive), ['Team lunch']);
  phone.ledger.save({ deleted: true }, phone.ledger.drive.archive[0]);
  await phone.ledger.sync('manual');

  tablet.use();
  await tablet.ledger.sync('history');
  assert.deepEqual(descriptions(tablet.ledger.drive.archive), []);
});

test('many uploads are merged into one Drive file', async () => {
  const drive = fakeDrive();
  const store = memoryStore();
  const first = await device({ drive, store });
  for (let index = 0; index < 31; index++) {
    first.ledger.save(entry({ description: 'Item ' + index }));
    await first.ledger.sync('manual');
  }
  assert.equal(drive.files.size, 1);
  assert.equal(first.ledger.drive.archive.length, 31);
  assert.equal((await store.entries()).filter(([key]) => key.startsWith('file:')).length, 1);

  const second = await device({ drive });
  await second.ledger.sync('history');
  assert.equal(second.ledger.drive.archive.length, 31);
});

test('history kept for another Google account is not shown', async () => {
  const store = memoryStore();
  await store.write([['meta', { owner: 'someone-else' }], ['file:x', [{ ...entry(), id: 'x', version: 'v', updated: 1 }]]]);
  const first = await device({ store });
  first.ledger.prefs.write('owner', 'account-1');
  assert.equal(await first.ledger.restore(), false);
  assert.equal(first.ledger.drive.archive.length, 0);
});

test('a failed upload keeps changes on the device', async () => {
  const drive = fakeDrive();
  const first = await device({ drive });
  first.ledger.save(entry());
  globalThis.fetch = (url, options) => new URL(url).pathname.startsWith('/upload/') ?
    Promise.resolve(new Response('{}', { status: 503 })) : drive.fetch(url, options);
  await assert.rejects(first.ledger.sync('manual'), /503/);
  assert.equal(first.ledger.pending().length, 1);
  assert.equal(first.ledger.drive.busy, false);
});

test('background sync never opens Google sign-in', async () => {
  const drive = fakeDrive();
  const first = await device({ drive });
  first.ledger.save(entry());
  assert.equal(await first.ledger.sync('auto'), undefined);
  assert.equal(drive.calls.length, 0);
  assert.equal(first.ledger.pending().length, 1);
});

test('a backup is due when a change has waited more than a day', async () => {
  const fresh = await device();
  fresh.ledger.save(entry());
  assert.equal(fresh.ledger.drive.due, false);
  const old = await device();
  old.ledger.prefs.write('operation:old', JSON.stringify({ ...entry(), id: 'old', version: 'old', updated: Date.now() - 2 * 86_400_000 }));
  assert.equal(old.ledger.drive.due, true);
});
