// Stand-ins for the browser, Google sign-in, Firebase and Google Drive, shared by the tests.
import { config } from '../config.js';
import { memoryStore } from '../store.js';
import { settings } from '../vault.js';

// Tests don't need 600,000 key-derivation rounds. Each keyring records its own count.
settings.iterations = 1000;
config.firebaseApiKey = 'test-key';
config.firebaseProjectId = 'folio-test';
config.googleClientId = 'test.apps.googleusercontent.com';

export function browserStorage() {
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
      id: {},
      oauth2: {
        initTokenClient: ({ callback }) => ({ requestAccessToken: () => callback({ access_token: 'drive-token', expires_in: 3600 }) }),
        hasGrantedAllScopes: () => true
      }
    }
  }
};

// A Google ID token from the sign-in button, for the given Firebase user.
export const googleCredential = uid => 'google:' + uid;

// Firebase Authentication, Firestore and Drive, enforcing the same access rules
// as firestore.rules. Server time advances 0.3 ms per request, so several commits
// can share a millisecond, as they can in Firestore.
export function fakeFirebase({ driveFiles = [] } = {}) {
  const docs = new Map();
  const users = new Set();
  const revoked = new Set();
  const calls = [];
  let clock = Date.UTC(2026, 11, 18) * 1000;
  let tokens = 0;
  const tick = () => (clock += 300);
  const iso = micros => new Date(Math.floor(micros / 1000)).toISOString().replace('Z', String(micros % 1000).padStart(3, '0') + 'Z');
  const milliseconds = micros => new Date(Math.floor(micros / 1000)).toISOString();
  const parse = text => {
    const [, base, extra = ''] = text.match(/^(.*?\.\d{3})(\d*)Z$/);
    return Date.parse(base + 'Z') * 1000 + Number(extra.padEnd(3, '0'));
  };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const failure = (status, message) => reply({ error: { code: status, message } }, status);
  const root = 'projects/folio-test/databases/(default)/documents/';
  const userOf = options => options.headers?.Authorization?.match(/^Bearer id:([^:]+):/)?.[1];
  const ownerOf = name => name.slice(root.length).match(/^users\/([^/]+)\//)?.[1];
  function allowed(uid, write) {
    if (write.delete) return ownerOf(write.delete) === uid;
    const { name, fields } = write.update;
    if (ownerOf(name) !== uid) return false;
    if (name.endsWith('/meta/keyring')) return Object.keys(fields).join() === 'payload' && fields.payload.stringValue.length <= 8192;
    const synced = write.updateTransforms?.some(item => item.fieldPath === 'synced' && item.setToServerValue === 'REQUEST_TIME');
    const updated = Number(fields.updated?.integerValue);
    const version = fields.version?.stringValue;
    const valid = synced && Object.keys(fields).every(key => ['payload', 'updated', 'version'].includes(key)) &&
      typeof fields.payload?.stringValue === 'string' && fields.payload.stringValue.length <= 4096 &&
      Number.isSafeInteger(updated) && typeof version === 'string' && version.length > 0 && version.length <= 64 &&
      name.slice(name.lastIndexOf('/') + 1).length <= 64;
    const old = docs.get(name);
    if (!valid || !old) return valid;
    const oldUpdated = Number(old.fields.updated.integerValue);
    return updated > oldUpdated || (updated === oldUpdated && version >= old.fields.version.stringValue);
  }
  async function fetch(url, options = {}) {
    const { hostname, pathname } = new URL(url);
    const method = options.method ?? 'GET';
    calls.push(method + ' ' + hostname + pathname);
    if (hostname === 'identitytoolkit.googleapis.com') {
      const body = JSON.parse(options.body);
      if (pathname.endsWith('accounts:signInWithIdp')) {
        const uid = new URLSearchParams(body.postBody).get('id_token')?.replace(/^google:/, '');
        if (!uid) return failure(400, 'INVALID_IDP_RESPONSE');
        users.add(uid);
        revoked.delete(uid);
        return reply({ localId: uid, email: uid + '@example.com', displayName: 'Person ' + uid, idToken: 'id:' + uid + ':' + ++tokens, refreshToken: 'refresh:' + uid, expiresIn: '3600' });
      }
      if (pathname.endsWith('accounts:delete')) {
        const uid = body.idToken.split(':')[1];
        users.delete(uid);
        revoked.add(uid);
        return reply({});
      }
    }
    if (hostname === 'securetoken.googleapis.com') {
      const uid = new URLSearchParams(options.body).get('refresh_token').replace(/^refresh:/, '');
      if (revoked.has(uid) || !users.has(uid)) return failure(400, 'TOKEN_EXPIRED');
      return reply({ id_token: 'id:' + uid + ':' + ++tokens, refresh_token: 'refresh:' + uid, expires_in: '3600', user_id: uid });
    }
    if (hostname === 'firestore.googleapis.com') {
      const uid = userOf(options);
      if (!uid || revoked.has(uid)) return failure(401, 'UNAUTHENTICATED');
      const path = decodeURIComponent(pathname.replace('/v1/', ''));
      const time = tick();
      if (path.endsWith(':commit')) {
        const { writes } = JSON.parse(options.body);
        if (writes.length > 500 || !writes.every(write => allowed(uid, write))) return failure(403, 'PERMISSION_DENIED');
        for (const write of writes) {
          if (write.delete) docs.delete(write.delete);
          else docs.set(write.update.name, { name: write.update.name, fields: { ...write.update.fields, synced: { timestampValue: milliseconds(time) } } });
        }
        return reply({ commitTime: iso(time) });
      }
      if (path.endsWith(':runQuery')) {
        const parent = path.slice(0, -':runQuery'.length);
        if (ownerOf(parent + '/') !== uid) return failure(403, 'PERMISSION_DENIED');
        const query = JSON.parse(options.body).structuredQuery;
        const collection = parent + '/' + query.from[0].collectionId + '/';
        const bySynced = query.orderBy[0].field.fieldPath === 'synced';
        const key = doc => bySynced ? [parse(doc.fields.synced.timestampValue), doc.name] : [0, doc.name];
        const compare = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
        let found = [...docs.values()].filter(doc => doc.name.startsWith(collection) && !doc.name.slice(collection.length).includes('/'));
        if (query.where) found = found.filter(doc => parse(doc.fields.synced.timestampValue) >= parse(query.where.fieldFilter.value.timestampValue));
        found.sort((a, b) => compare(key(a), key(b)));
        if (query.startAt) {
          const values = query.startAt.values;
          const start = bySynced ? [parse(values[0].timestampValue), values[1].referenceValue] : [0, values[0].referenceValue];
          found = found.filter(doc => compare(key(doc), start) > 0);
        }
        found = found.slice(0, query.limit);
        if (query.select) found = found.map(doc => ({ name: doc.name, fields: {} }));
        calls.push('read ' + Math.max(1, found.length));
        return reply(found.length ? found.map(document => ({ document: structuredClone(document), readTime: iso(time) })) : [{ readTime: iso(time) }]);
      }
      if (ownerOf(path) !== uid) return failure(403, 'PERMISSION_DENIED');
      if (method === 'GET') return docs.has(path) ? reply(structuredClone(docs.get(path))) : failure(404, 'NOT_FOUND');
      if (method === 'PATCH') {
        const write = { update: { name: path, fields: JSON.parse(options.body).fields } };
        if (!allowed(uid, write)) return failure(403, 'PERMISSION_DENIED');
        docs.set(path, { name: path, fields: write.update.fields });
        return reply(docs.get(path));
      }
    }
    if (hostname === 'www.googleapis.com' && options.headers?.Authorization === 'Bearer drive-token') {
      if (pathname === '/drive/v3/files') return reply({ files: driveFiles.map((file, index) => ({ id: 'drive-' + index })) });
      const index = pathname.match(/drive-(\d+)$/)?.[1];
      if (index !== undefined && driveFiles[index]) return reply(driveFiles[index]);
    }
    return failure(404, 'NOT_FOUND');
  }
  const entries = uid => [...docs.values()].filter(doc => doc.name.startsWith(root + 'users/' + uid + '/entries/'));
  return {
    fetch, calls, docs, users,
    // Each entry as stored in the account: a row, or an encrypted envelope.
    payloads: uid => entries(uid).map(doc => JSON.parse(doc.fields.payload.stringValue)),
    keyring: uid => {
      const doc = docs.get(root + 'users/' + uid + '/meta/keyring');
      return doc && JSON.parse(doc.fields.payload.stringValue);
    },
    // Firestore bills each document a query returns, and at least one per query.
    reads: () => calls.filter(call => call.startsWith('read ')).reduce((total, call) => total + Number(call.slice(5)), 0)
  };
}
const offline = () => Promise.reject(new TypeError('Failed to fetch'));
// Each device loads its own copy of ledger.js, with its own browser storage,
// as the app does on startup. Call use() before acting on an earlier device.
let instances = 0;
// session is the tab's sessionStorage: pass it again to simulate a reload of the same tab.
export async function device({ backend, storage = browserStorage(), store = memoryStore(), session = browserStorage() } = {}) {
  const use = () => {
    globalThis.localStorage = storage;
    globalThis.sessionStorage = session;
    globalThis.fetch = backend?.fetch ?? offline;
  };
  use();
  const ledger = await import('../ledger.js?device=' + ++instances);
  ledger.useStore(store);
  await ledger.loadPending();
  await ledger.restore();
  return { ledger, storage, store, session, use };
}
// A device signed in to the given account.
export async function signedIn(backend, uid = 'person-1', options = {}) {
  const result = await device({ backend, ...options });
  await result.ledger.signIn(googleCredential(uid));
  return result;
}
export const entry = (fields = {}) => ({
  type: 'expense', description: 'Groceries', amount: 125050, currency: 'INR', date: '2026-12-01', category: 'Food & groceries', note: '', ...fields
});
export const descriptions = rows => rows.filter(row => !row.deleted).map(row => row.description).sort();
// True when no stored value on the device or in the account contains this text.
export function hidden(text, ...places) {
  return places.every(place => !JSON.stringify(place).includes(text));
}
