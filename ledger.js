import { config } from './config.js';
import { browserStore } from './store.js';
import {
  createKeyring, isKeyring, isSealed, openWithPassphrase, openWithRecoveryCode, openWithSecret, seal, unseal, unwrapDataKey, withPassphrase,
  withRecoveryCode, wrapDataKey, wrapWithSecret
} from './vault.js';

const prefix = 'folio-v1:' + new URL('./', import.meta.url).pathname + ':';
// Unsynced changes: 'change:<version>' in IndexedDB. Earlier versions kept them in
// localStorage as 'operation:<version>', which stays the fallback where IndexedDB fails.
const change = 'change:';
const operation = 'operation:';
const day = 24 * 60 * 60 * 1000;
// Firestore allows 500 writes per commit. Smaller commits keep each request quick.
const commitSize = 200;
const pageSize = 500;
// Longest stored entry the Firestore rules accept, in characters.
const payloadLimit = 4096;
const identityApi = 'https://identitytoolkit.googleapis.com/v1/';
const tokenApi = 'https://securetoken.googleapis.com/v1/token';
const driveScope = 'https://www.googleapis.com/auth/drive.appdata';
const read = (key, fallback = '') => localStorage.getItem(prefix + key) ?? fallback;
const write = (key, value) => localStorage.setItem(prefix + key, value);
const forget = key => localStorage.removeItem(prefix + key);
// This tab's sessionStorage: kept across reloads, cleared when the tab or app closes.
export const sessionPrefs = {
  read: key => { try { return globalThis.sessionStorage?.getItem(prefix + key) ?? ''; } catch { return ''; } },
  write: (key, value) => { try { globalThis.sessionStorage?.setItem(prefix + key, value); } catch { /* Reloads ask for the passphrase. */ } },
  forget: key => { try { globalThis.sessionStorage?.removeItem(prefix + key); } catch { /* Nothing kept. */ } }
};
// IndexedDB entry: a key that wraps the data key for reloads. It can't be read out of the browser.
const unlockKey = 'unlock-key';
const categories = {
  expense: ['Food & groceries', 'Shopping', 'Home & bills', 'Transport', 'Entertainment', 'Health', 'Travel', 'Other'],
  income: ['Salary', 'Freelance', 'Interest', 'Gifts', 'Other income']
};
export const currencies = ['INR', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'SGD', 'AED'];
export const prefs = { read, write, owns: key => key?.startsWith(prefix) };
export const categoryNames = categories;
export const dateKey = (d = new Date()) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
export function latest(records) {
  const merged = new Map();
  for (const row of records) {
    const old = merged.get(row.id);
    if (!old || row.updated > old.updated || (row.updated === old.updated && row.version > old.version)) merged.set(row.id, row);
  }
  return [...merged.values()];
}
const shortText = (value, limit) => typeof value === 'string' && value.length <= limit;
function valid(row) {
  return Boolean(row) && shortText(row.id, 64) && row.id.length > 0 && shortText(row.version, 64) && row.version.length > 0 && Number.isSafeInteger(row.updated) &&
    (row.deleted === true || (['income', 'expense'].includes(row.type) && currencies.includes(row.currency) &&
      Number.isSafeInteger(row.amount) && row.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
      shortText(row.description, 100) && shortText(row.category, 60) && shortText(row.note, 240)));
}
function folioError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const passphraseNeeded = () => folioError('Your journal is encrypted. Enter your Folio passphrase to open it on this device.', 'passphrase');
const signInNeeded = () => folioError('Sign in again to sync your journal.', 'signed-out');

let store = browserStore(prefix);
let restoring = Promise.resolve(false);
// Decrypted copies, held in memory only while Folio is open and unlocked.
let pendingRows = new Map();
// The account's entries, as last read from Firestore: id → row.
let synced = new Map();
// Whether the account's copy of each entry is encrypted: id → boolean.
let sealedRemote = new Map();
// Firestore time from which the next sync reads changes.
let cursor = '';
let loaded = false;
let saved = false;
let busy = false;
let lockRequested = false;
let dataKey = null;
// An encrypted journal in the account that this device has not opened yet.
let accountKeyring = null;
// The keyring stored in the account at the last sync, or null.
let remoteKeyring = null;
let idToken = '';
let idTokenExpires = 0;
let expired = false;

function localKeyring() {
  try {
    const keyring = JSON.parse(read('keyring') || 'null');
    return isKeyring(keyring) && !keyring.disabled ? keyring : null;
  } catch {
    return null;
  }
}
// The signed-in account: { uid, email, name, refreshToken }. The short-lived ID token stays in memory.
function session() {
  try {
    const value = JSON.parse(read('session') || 'null');
    return value?.uid && value.refreshToken ? value : null;
  } catch {
    return null;
  }
}
export const account = {
  // This copy of Folio has a Firebase project to sign in to.
  get configured() { return Boolean(config.firebaseApiKey && config.firebaseProjectId && config.googleClientId); },
  get signedIn() { return Boolean(session()); },
  get user() {
    const current = session();
    return current ? { uid: current.uid, email: current.email, name: current.name } : null;
  },
  // The device holds an account's journal, but its sign-in has ended.
  get expired() { return expired || (Boolean(read('uid')) && !session()); },
  // The person chose to use Folio without an account.
  get guest() { return read('guest') === 'yes'; },
  get history() { return [...synced.values()]; },
  // The journal was read from the account during this session.
  get loaded() { return loaded; },
  // The account's journal from an earlier session is kept on this device.
  get saved() { return saved; },
  get busy() { return busy; },
  // The privacy lock encrypts this device's journal.
  get encrypted() { return Boolean(localKeyring()); },
  // The account's journal is encrypted and this device needs the passphrase to open it.
  get joinable() { return Boolean(accountKeyring); },
  // This device can open the encrypted journal with its passkey.
  get fingerprint() { return Boolean(fingerprintSlot()); },
  // A change has waited more than a day to reach the account.
  get due() {
    const rows = pending();
    return rows.length > 0 && Date.now() - Math.min(...rows.map(row => row.updated)) >= day;
  }
};
export function useGuestMode(on) {
  if (on) write('guest', 'yes');
  else forget('guest');
}
// Replaces the on-device store, for tests.
export function useStore(next) { store = next; }

export function pending() {
  return [...pendingRows.values()];
}
let channel;
let announcing = false;
const changesChannel = () => {
  if (!channel && typeof BroadcastChannel === 'function') {
    channel = new BroadcastChannel(prefix + 'changes');
    // Node, in tests: don't keep the process running.
    channel.unref?.();
  }
  return channel;
};
// Tells Folio's other tabs that this device's unsynced changes changed. IndexedDB,
// unlike localStorage, has no storage event.
function announce() {
  if (announcing) return;
  announcing = true;
  setTimeout(() => {
    announcing = false;
    changesChannel()?.postMessage('changes');
  }, 0);
}
// Calls back when another tab saves, syncs or clears this device's changes.
export function watchChanges(callback) {
  const listener = changesChannel();
  if (listener) listener.onmessage = () => callback();
}
// Reads this device's unsynced changes, decrypting them while Folio is unlocked.
// Moves any that earlier versions kept in localStorage into IndexedDB.
export async function loadPending() {
  const raws = [];
  if (!store.fallback) {
    try {
      for (const [, raw] of await store.entries(change)) raws.push(raw);
    } catch (error) {
      console.warn('Folio could not read the changes kept on this device:', error);
    }
  }
  const moves = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix + operation)) continue;
    try {
      const raw = JSON.parse(localStorage.getItem(key));
      raws.push(raw);
      moves.push([key, raw]);
    } catch (error) {
      console.warn('Folio skipped a change it could not read:', error);
    }
  }
  const next = new Map();
  for (let row of raws) {
    try {
      if (isSealed(row)) {
        if (!dataKey) continue;
        row = await unseal(dataKey, row);
      }
      if (valid(row)) next.set(row.version, row);
    } catch (error) {
      console.warn('Folio skipped a change it could not read:', error);
    }
  }
  pendingRows = next;
  if (!moves.length || store.fallback) return;
  try {
    // Encrypted changes move as they are, so this works while Folio is locked.
    await store.write(moves.map(([key, raw]) => [change + key.slice((prefix + operation).length), raw]));
    for (const [key] of moves) localStorage.removeItem(key);
  } catch (error) {
    console.warn('Folio will move its changes into IndexedDB later:', error);
  }
}
// Stores rows as unsynced changes, encrypted while the lock is on, in one IndexedDB
// transaction. Where IndexedDB is missing or fails, they go to localStorage.
async function storeChanges(rows) {
  if (!rows.length) return;
  const values = [];
  for (const row of rows) values.push([row, dataKey ? await seal(dataKey, row) : row]);
  let inStore = false;
  if (!store.fallback) {
    try {
      await store.write(values.map(([row, value]) => [change + row.version, value]));
      inStore = true;
    } catch (error) {
      console.warn('Folio is keeping changes in localStorage because IndexedDB failed:', error);
    }
  }
  try {
    for (const [row, value] of values) {
      // An older copy of the same change may be in localStorage, for example unencrypted.
      if (inStore) forget(operation + row.version);
      else write(operation + row.version, JSON.stringify(value));
      pendingRows.set(row.version, row);
    }
  } finally {
    announce();
  }
}
// Removes changes that reached the account.
async function dropChanges(versions) {
  if (!versions.length) return;
  for (const version of versions) {
    forget(operation + version);
    pendingRows.delete(version);
  }
  if (!store.fallback) {
    // Left behind if this fails: the next sync finds them already in the account and removes them.
    await store.write([], versions.map(version => change + version)).catch(error => console.warn('Folio could not tidy its synced changes:', error));
  }
  announce();
}
// Stores pending changes again so they match the lock setting.
function rewritePending() {
  return storeChanges(pending());
}
function needsUnlock() {
  if (localKeyring() && !dataKey) throw new Error('Unlock Folio first.');
}
export async function save(fields, previous) {
  needsUnlock();
  const version = crypto.randomUUID();
  const row = { ...fields, id: previous?.id ?? version, version, updated: Math.max(Date.now(), (previous?.updated ?? 0) + 1) };
  if (!valid(row)) throw new Error('Check the amount, date and transaction details.');
  await storeChanges([row]);
}

const importFields = ['id', 'version', 'updated', 'type', 'description', 'amount', 'currency', 'date', 'category', 'note'];
// Adds rows to the journal as pending changes. Entries already in the journal,
// or with a newer edit in it, are skipped, so importing twice is safe.
async function importRows(rows) {
  needsUnlock();
  const current = new Map(latest([...synced.values(), ...pending()]).map(row => [row.id, row]));
  const result = { added: 0, skipped: 0, invalid: 0 };
  const accepted = [];
  for (const source of rows) {
    const row = {};
    for (const key of importFields) if (source && typeof source === 'object' && Object.hasOwn(source, key)) row[key] = source[key];
    if (source?.deleted === true) row.deleted = true;
    if (typeof row.id !== 'string' || !row.id) row.id = crypto.randomUUID();
    if (typeof row.version !== 'string' || !row.version) row.version = crypto.randomUUID();
    if (!Number.isSafeInteger(row.updated)) row.updated = Date.now();
    if (!row.deleted) row.note ??= '';
    if (!valid(row)) {
      result.invalid++;
      continue;
    }
    const existing = current.get(row.id);
    if (existing && (existing.version === row.version || existing.updated >= row.updated)) {
      result.skipped++;
      continue;
    }
    accepted.push(row);
    current.set(row.id, row);
    result.added++;
  }
  try {
    await storeChanges(accepted);
  } catch {
    throw new Error('This device ran out of storage before the import finished. Sync, then import the file again.');
  }
  return result;
}
// Adds transactions from a Folio JSON export.
export async function importBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This file is not a Folio JSON export.');
  }
  const rows = Array.isArray(data) ? data : data?.transactions;
  if (!Array.isArray(rows)) throw new Error('This file is not a Folio JSON export.');
  return importRows(rows.filter(row => row?.deleted !== true));
}
// Versions of Folio before accounts kept Google Drive history on the device.
// Moves it into pending changes, so it reaches the account at the next sync.
export async function migrateLegacy() {
  if (localKeyring() && !dataKey) return 0;
  let entries;
  try {
    entries = await store.entries();
  } catch {
    return 0;
  }
  const files = entries.filter(([key]) => key.startsWith('file:'));
  const meta = entries.find(([key]) => key === 'meta')?.[1];
  const legacyMeta = Boolean(meta) && !('uid' in meta);
  if (!files.length && !legacyMeta) return 0;
  const batch = raw => Array.isArray(raw) ? raw : raw?.schema === 1 && Array.isArray(raw.records) ? raw.records : [];
  let result;
  try {
    result = await importRows(latest(files.flatMap(([, raw]) => batch(raw)).filter(valid)));
  } catch (error) {
    console.warn('Folio will move its earlier Drive history later:', error);
    return 0;
  }
  await store.write([], [...files.map(([key]) => key), ...(legacyMeta ? ['meta'] : [])]);
  ['owner', 'email', 'client'].forEach(forget);
  return result.added;
}

// Loads the account's journal kept on this device.
export function restore() {
  restoring = (async () => {
    try {
      const uid = session()?.uid ?? read('uid');
      if (!uid || (localKeyring() && !dataKey)) return false;
      const entries = await store.entries();
      const meta = entries.find(([key]) => key === 'meta')?.[1];
      if (meta?.uid !== uid) return false;
      const rows = new Map();
      const remote = new Map();
      let complete = true;
      for (const [key, value] of entries) {
        if (!key.startsWith('entry:')) continue;
        try {
          const row = isSealed(value.raw) ? await unseal(dataKey, value.raw) : value.raw;
          if (!valid(row)) throw new Error('Not a Folio entry.');
          rows.set(row.id, row);
          remote.set(row.id, value.sealed === true);
        } catch (error) {
          complete = false;
          console.warn('Folio skipped an entry kept on this device:', error);
        }
      }
      synced = rows;
      sealedRemote = remote;
      // Read everything again at the next sync if part of the copy is unreadable.
      cursor = complete ? meta.cursor ?? '' : '';
      saved = true;
      return true;
    } catch (error) {
      console.warn('Folio could not read the journal kept on this device:', error);
      return false;
    }
  })();
  return restoring;
}
// Keeps account entries on this device: 'entry:<id>' → { raw, sealed }. raw is
// encrypted while the lock is on; sealed says whether the account's copy is.
async function cacheEntries(rows) {
  if (!read('uid')) return;
  try {
    const puts = [];
    for (const row of rows) puts.push(['entry:' + row.id, { raw: dataKey ? await seal(dataKey, row) : row, sealed: sealedRemote.get(row.id) === true }]);
    puts.push(['meta', { uid: read('uid'), cursor }]);
    await store.write(puts);
    saved = true;
  } catch (error) {
    console.warn('Folio could not keep your journal on this device:', error);
  }
}

// Lets this tab reopen the journal after a reload without the passphrase: the data
// key, wrapped with a key that stays in IndexedDB, goes to this tab's sessionStorage.
// Either half alone opens nothing. Locking removes it.
async function rememberUnlock() {
  const keyring = localKeyring();
  if (!dataKey || !keyring || store.fallback || !globalThis.sessionStorage) return;
  try {
    let wrapping = (await store.entries(unlockKey)).find(([key]) => key === unlockKey)?.[1];
    if (!wrapping) {
      wrapping = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
      await store.write([[unlockKey, wrapping]]);
    }
    sessionPrefs.write('unlock', JSON.stringify({ keyring: keyring.id, ...await wrapDataKey(dataKey, wrapping) }));
  } catch (error) {
    console.warn('Folio will ask for the passphrase after a reload:', error);
  }
}
// After a reload, reopens the journal this tab had unlocked. Returns whether it did.
// Call loadPending and restore afterwards.
export async function resumeUnlock() {
  const keyring = localKeyring();
  if (dataKey || !keyring) return Boolean(dataKey);
  try {
    const saved = JSON.parse(sessionPrefs.read('unlock') || 'null');
    if (saved?.keyring !== keyring.id) return false;
    const wrapping = (await store.entries(unlockKey)).find(([key]) => key === unlockKey)?.[1];
    if (!wrapping) return false;
    dataKey = await unwrapDataKey(saved, wrapping);
    lockRequested = false;
    return true;
  } catch (error) {
    console.warn('Folio could not reopen the journal after the reload:', error);
    sessionPrefs.forget('unlock');
    return false;
  }
}
// Fingerprint unlock: the data key wrapped with this device's passkey secret,
// kept only on this device: { keyring, credential, prfSalt, salt, iv, key }.
function fingerprintSlot() {
  try {
    const slot = JSON.parse(read('fingerprint') || 'null');
    const keyring = localKeyring();
    return keyring && slot?.keyring === keyring.id && typeof slot.credential === 'string' && typeof slot.prfSalt === 'string' &&
      typeof slot.key === 'string' ? slot : null;
  } catch {
    return null;
  }
}
// What fingerprint.js needs to ask the passkey for its secret, or null.
export function fingerprintRequest() {
  const slot = fingerprintSlot();
  return slot && { credential: slot.credential, prfSalt: slot.prfSalt };
}
export async function enableFingerprint({ credential, prfSalt, secret }) {
  const keyring = localKeyring();
  if (!keyring) throw new Error('Turn on the privacy lock first.');
  needsUnlock();
  write('fingerprint', JSON.stringify({ schema: 1, keyring: keyring.id, credential, prfSalt, ...await wrapWithSecret(dataKey, secret) }));
}
// Turns fingerprint unlock off. Returns the passkey's ID, so the app can ask to remove it.
export function disableFingerprint() {
  let credential = '';
  try {
    credential = JSON.parse(read('fingerprint') || 'null')?.credential ?? '';
  } catch {
    // Removed below.
  }
  forget('fingerprint');
  return credential;
}
export async function unlockWithFingerprint(secret) {
  const slot = fingerprintSlot();
  if (!slot) throw new Error('Fingerprint unlock is off on this device. Use your passphrase.');
  const key = await openWithSecret(slot, secret);
  lockRequested = false;
  dataKey = key;
  await loadPending();
  await restore();
  await rememberUnlock();
}

// Clears decrypted data from memory. Waits for a running sync to finish first.
export function lock() {
  if (busy) {
    lockRequested = true;
    return;
  }
  sessionPrefs.forget('unlock');
  dataKey = null;
  pendingRows = new Map();
  synced = new Map();
  sealedRemote = new Map();
  loaded = false;
  saved = false;
}
export async function unlock(passphrase) {
  const key = await openWithPassphrase(localKeyring(), passphrase);
  // A lock asked for during a sync that is still running no longer applies.
  lockRequested = false;
  dataKey = key;
  await loadPending();
  await restore();
  await rememberUnlock();
}
// Makes a keyring this device's lock and re-stores the device's copy encrypted.
// The next sync encrypts the account's copy.
async function adopt(keyring, key) {
  lockRequested = false;
  await loadPending();
  write('keyring', JSON.stringify(keyring));
  forget('privacyLock');
  // A passkey set up for an earlier lock can't open this one.
  forget('fingerprint');
  accountKeyring = null;
  dataKey = key;
  await rewritePending();
  await cacheEntries([...synced.values()]);
  await rememberUnlock();
}
// Turns on encryption with a new passphrase. Returns the recovery key to show once.
export async function enableEncryption(passphrase) {
  if (localKeyring()) throw new Error('The privacy lock is already on.');
  if (accountKeyring) throw passphraseNeeded();
  const { keyring, dataKey: key, recoveryCode } = await createKeyring(passphrase);
  await adopt(keyring, key);
  return recoveryCode;
}
// Opens the account's encrypted journal on this device.
export async function joinWithPassphrase(passphrase) {
  if (!accountKeyring) throw new Error('There is no encrypted journal to open.');
  const keyring = accountKeyring;
  await adopt(keyring, await openWithPassphrase(keyring, passphrase));
}
// Opens the journal with the recovery key and sets a new passphrase.
export async function recoverWithCode(code, passphrase) {
  const keyring = localKeyring() ?? accountKeyring;
  if (!keyring) throw new Error('The privacy lock is off.');
  const key = await openWithRecoveryCode(keyring, code);
  const next = await withPassphrase(keyring, key, passphrase);
  if (localKeyring()) {
    write('keyring', JSON.stringify(next));
    lockRequested = false;
    dataKey = key;
    await loadPending();
    await restore();
    await rememberUnlock();
  } else {
    await adopt(next, key);
  }
}
export async function changePassphrase(current, next) {
  const keyring = localKeyring();
  const key = await openWithPassphrase(keyring, current);
  write('keyring', JSON.stringify(await withPassphrase(keyring, key, next)));
}
export async function replaceRecoveryCode(passphrase) {
  const keyring = localKeyring();
  const { keyring: next, recoveryCode } = await withRecoveryCode(keyring, await openWithPassphrase(keyring, passphrase));
  write('keyring', JSON.stringify(next));
  return recoveryCode;
}
// Turns encryption off. For a signed-in device, rewrites the account's journal
// unencrypted first, then tells other devices the lock is off.
export async function disableEncryption(passphrase) {
  const keyring = localKeyring();
  if (!keyring) return;
  if (busy) throw new Error('Folio is syncing. Try again in a moment.');
  await openWithPassphrase(keyring, passphrase);
  busy = true;
  try {
    if (session()) {
      let conflict = false;
      try {
        await pull();
      } catch (error) {
        // The account uses another device's lock. Only this device's copy needs to change.
        if (error.code !== 'conflict') throw error;
        conflict = true;
      }
      if (!conflict) {
        await rewriteRemote(null);
        if (remoteKeyring?.id === keyring.id) await putKeyring({ schema: 1, id: keyring.id, updated: Date.now(), disabled: true });
      }
    }
    forgetLockKeys();
    dataKey = null;
    await rewritePending();
    await cacheEntries([...synced.values()]);
  } finally {
    finish();
  }
}
// Removes the lock's keys from this device: the keyring, fingerprint unlock and the reload key.
function forgetLockKeys() {
  forget('keyring');
  forget('fingerprint');
  sessionPrefs.forget('unlock');
  store.write([], [unlockKey]).catch(() => {});
}

let persistAsked = false;
// Asks the browser not to clear Folio's storage when the device runs low on space.
export async function keepStorage() {
  if (persistAsked || !globalThis.navigator?.storage?.persist) return;
  persistAsked = true;
  try {
    if (!await navigator.storage.persisted()) await navigator.storage.persist();
  } catch {
    // Storage still works without the guarantee.
  }
}
let gisLoading;
// Loads Google Identity Services, used for the sign-in button and Drive import.
export function prepareGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve();
  gisLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = resolve;
    script.onerror = () => {
      gisLoading = undefined;
      script.remove();
      reject(new Error('Google sign-in could not load. Check your connection and try again.'));
    };
    document.head.append(script);
  });
  return gisLoading;
}

const authErrors = {
  TOKEN_EXPIRED: 'Your sign-in has ended. Sign in again to sync your journal.',
  INVALID_REFRESH_TOKEN: 'Your sign-in has ended. Sign in again to sync your journal.',
  USER_NOT_FOUND: 'This account no longer exists.',
  USER_DISABLED: 'This account has been disabled.',
  OPERATION_NOT_ALLOWED: 'Google sign-in is not turned on for this copy of Folio.',
  INVALID_IDP_RESPONSE: 'Google sign-in could not be confirmed. Try again.',
  CREDENTIAL_TOO_OLD_LOGIN_AGAIN: 'For your security, sign in again to confirm.'
};
const endedSession = ['TOKEN_EXPIRED', 'INVALID_REFRESH_TOKEN', 'USER_NOT_FOUND', 'USER_DISABLED'];
async function authRequest(url, body, form = false) {
  const response = await fetch(url + '?key=' + encodeURIComponent(config.firebaseApiKey), {
    method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: form ? new URLSearchParams(body) : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(data?.error?.message ?? '').split(/[ :]/)[0];
    throw folioError(authErrors[code] ?? 'Sign-in failed' + (code ? ' (' + code + ')' : '') + '. Try again.', code || 'auth');
  }
  return data;
}
// Exchanges a Google ID token from the sign-in button for a Firebase session.
async function firebaseSignIn(credential) {
  if (!account.configured) throw new Error('Accounts are not set up on this copy of Folio.');
  const data = await authRequest(identityApi + 'accounts:signInWithIdp', {
    postBody: new URLSearchParams({ id_token: credential, providerId: 'google.com' }).toString(),
    requestUri: globalThis.location?.origin ?? 'http://localhost', returnSecureToken: true, returnIdpCredential: true
  });
  idToken = data.idToken;
  idTokenExpires = Date.now() + Math.max(0, Number(data.expiresIn) - 60) * 1000;
  return data;
}
export async function signIn(credential) {
  const previous = read('uid');
  const data = await firebaseSignIn(credential);
  if (previous && previous !== data.localId) {
    idToken = '';
    throw folioError('This device has another account\'s journal. Sign in with that account, or sign out first.', 'other-account');
  }
  write('uid', data.localId);
  write('session', JSON.stringify({ uid: data.localId, email: data.email ?? '', name: data.displayName ?? '', refreshToken: data.refreshToken }));
  forget('guest');
  expired = false;
  if (previous !== data.localId && !(localKeyring() && !dataKey)) await restore();
  return account.user;
}
async function token() {
  if (idToken && Date.now() < idTokenExpires) return idToken;
  const current = session();
  if (!current) throw signInNeeded();
  try {
    const data = await authRequest(tokenApi, { grant_type: 'refresh_token', refresh_token: current.refreshToken }, true);
    if (data.user_id !== current.uid) throw signInNeeded();
    idToken = data.id_token;
    idTokenExpires = Date.now() + Math.max(0, Number(data.expires_in) - 60) * 1000;
    if (data.refresh_token && data.refresh_token !== current.refreshToken) write('session', JSON.stringify({ ...current, refreshToken: data.refresh_token }));
    return idToken;
  } catch (error) {
    if (endedSession.includes(error.code) || error.code === 'signed-out') {
      forget('session');
      idToken = '';
      expired = true;
    }
    throw error;
  }
}
const documents = () => 'projects/' + config.firebaseProjectId + '/databases/(default)/documents';
const userPath = () => documents() + '/users/' + read('uid');
async function firestore(method, path, body, retried = false) {
  const response = await fetch('https://firestore.googleapis.com/v1/' + path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + await token(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body)
  });
  if (response.status === 404 && method === 'GET') return null;
  if (response.status === 401) {
    // The ID token was rejected early, for example after a clock change. Get a new one and try once more.
    idToken = '';
    if (!retried) return firestore(method, path, body, true);
    throw new Error('Your sign-in needed refreshing. Sync again.');
  }
  if (!response.ok) {
    const error = new Error(response.status === 429 ? 'Folio reached its free daily limit. Your changes are safe on this device and sync later.' :
      response.status === 403 ? 'Your account refused this change. Sync again. If it keeps happening, check the Firestore rules.' :
      'Folio could not reach your account (' + response.status + '). Your changes stay on this device.');
    error.status = response.status;
    throw error;
  }
  return response.json();
}
const text = value => ({ stringValue: value });
async function readKeyring() {
  const doc = await firestore('GET', userPath() + '/meta/keyring');
  if (!doc) return null;
  try {
    const value = JSON.parse(doc.fields?.payload?.stringValue);
    if (isKeyring(value)) return value;
  } catch {
    // Reported below.
  }
  throw new Error('The privacy lock settings in your account could not be read.');
}
async function putKeyring(value) {
  await firestore('PATCH', userPath() + '/meta/keyring', { fields: { payload: text(JSON.stringify(value)) } });
  remoteKeyring = value;
}
// Compares the account's keyring with this device's, before any entry is read.
// Returns true when another device turned the lock off.
function reconcileKeyring() {
  const remote = remoteKeyring;
  const local = localKeyring();
  if (!local) {
    accountKeyring = remote && !remote.disabled ? remote : null;
    if (accountKeyring) throw passphraseNeeded();
    return false;
  }
  accountKeyring = null;
  if (!remote) return false;
  if (remote.id !== local.id) {
    // A lock that was turned off earlier: this device's newer lock replaces it.
    if (remote.disabled) return false;
    throw folioError('Your account uses a different privacy lock passphrase. Turn off the lock on this device, then sync again.', 'conflict');
  }
  if (remote.updated <= local.updated) return false;
  if (remote.disabled) return true;
  // The passphrase or recovery key changed on another device. The data key is the same.
  write('keyring', JSON.stringify(remote));
  return false;
}
// Firestore reports times in microseconds but stores server times in milliseconds,
// so reading again from the start of the last read's millisecond never misses a change.
const toMillisecond = time => time.replace(/(\.\d{3})\d*Z$/, '$1Z');
// Reads entries changed in the account since the last sync.
async function pull() {
  remoteKeyring = await readKeyring();
  const disabledElsewhere = reconcileKeyring();
  const changed = [];
  let readTime = '';
  let after;
  for (;;) {
    const query = {
      from: [{ collectionId: 'entries' }],
      orderBy: [{ field: { fieldPath: 'synced' }, direction: 'ASCENDING' }, { field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      limit: pageSize
    };
    if (cursor) query.where = { fieldFilter: { field: { fieldPath: 'synced' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: cursor } } };
    if (after) query.startAt = { values: [{ timestampValue: after.synced }, { referenceValue: after.name }], before: false };
    const results = await firestore('POST', userPath() + ':runQuery', { structuredQuery: query });
    readTime ||= results.find(result => result.readTime)?.readTime ?? '';
    const docs = results.map(result => result.document).filter(Boolean);
    for (const doc of docs) {
      let row;
      try {
        const raw = JSON.parse(doc.fields?.payload?.stringValue ?? 'null');
        row = isSealed(raw) ? await unseal(dataKey, raw) : raw;
        sealedRemote.set(row?.id, isSealed(raw));
      } catch {
        throw new Error('Some entries in your account could not be opened with this passphrase.');
      }
      if (!valid(row) || !doc.name.endsWith('/entries/' + row.id)) continue;
      synced.set(row.id, row);
      changed.push(row);
    }
    if (docs.length < pageSize) break;
    const last = docs.at(-1);
    after = { synced: last.fields.synced.timestampValue, name: last.name };
  }
  if (readTime) cursor = toMillisecond(readTime);
  loaded = true;
  await cacheEntries(changed);
  if (disabledElsewhere) {
    // Turned off on another device, which rewrote the account's journal unencrypted.
    forgetLockKeys();
    dataKey = null;
    await rewritePending();
    await cacheEntries([...synced.values()]);
  }
}
// Writes rows to the account, encrypted with key when it is set.
async function push(rows, key = dataKey) {
  for (let index = 0; index < rows.length; index += commitSize) {
    const batch = rows.slice(index, index + commitSize);
    const writes = [];
    for (const row of batch) {
      const payload = JSON.stringify(key ? await seal(key, row) : row);
      if (payload.length > payloadLimit) throw new Error('An entry is too long to sync. Shorten its description or note.');
      writes.push({
        update: {
          name: userPath() + '/entries/' + row.id,
          fields: { payload: text(payload), updated: { integerValue: String(row.updated) }, version: text(row.version) }
        },
        updateTransforms: [{ fieldPath: 'synced', setToServerValue: 'REQUEST_TIME' }]
      });
    }
    await firestore('POST', documents() + ':commit', { writes });
    for (const row of batch) {
      synced.set(row.id, row);
      sealedRemote.set(row.id, Boolean(key));
    }
    await cacheEntries(batch);
  }
}
// Rewrites account entries whose encryption doesn't match the lock setting.
function rewriteRemote(key) {
  return push([...synced.values()].filter(row => sealedRemote.get(row.id) !== Boolean(key)), key);
}
// Stores this device's keyring in the account when it has none, an older one,
// or a lock that was turned off before this device turned it on again.
async function publishKeyring() {
  const local = localKeyring();
  const remote = remoteKeyring;
  if (!local || (remote && remote.id === local.id && remote.updated >= local.updated)) return;
  await putKeyring(local);
}
function finish() {
  busy = false;
  if (lockRequested) {
    lockRequested = false;
    lock();
  }
}
// Reads changes from the account, then uploads this device's changes.
export async function sync() {
  if (busy) return;
  needsUnlock();
  if (!session()) throw signInNeeded();
  busy = true;
  try {
    await restoring;
    await pull();
    await publishKeyring();
    const snapshot = pending();
    const winners = latest([...synced.values(), ...snapshot]);
    const changes = winners.filter(row => synced.get(row.id)?.version !== row.version);
    if (changes.length) await push(changes);
    await dropChanges(snapshot.map(row => row.version));
    if (snapshot.length) write('lastSync', Date.now());
    await rewriteRemote(dataKey);
    return snapshot.length ? 'Synced to your account.' : 'Your journal is up to date.';
  } finally {
    finish();
  }
}
// Removes the account's journal and settings from this device.
async function clearDevice() {
  for (const key of Object.keys(localStorage)) if (key.startsWith(prefix + operation)) localStorage.removeItem(key);
  ['session', 'uid', 'keyring', 'lastSync', 'privacyLock', 'guest', 'fingerprint'].forEach(forget);
  sessionPrefs.forget('unlock');
  dataKey = null;
  accountKeyring = null;
  remoteKeyring = null;
  pendingRows = new Map();
  synced = new Map();
  sealedRemote = new Map();
  cursor = '';
  loaded = false;
  saved = false;
  idToken = '';
  expired = false;
  // Clears the account's entries and the unsynced changes.
  await store.write([], [], true).catch(error => console.warn('Folio could not clear this device\'s copy:', error));
  announce();
}
// Signs out and removes this account's journal from the device. It stays in the account.
export async function signOut() {
  if (busy) throw new Error('Folio is syncing. Try again in a moment.');
  await clearDevice();
}
// Deletes every entry and the account itself, after a fresh Google sign-in.
export async function deleteAccount(credential) {
  if (busy) throw new Error('Folio is syncing. Try again in a moment.');
  const uid = read('uid');
  const data = await firebaseSignIn(credential);
  if (data.localId !== uid) throw new Error('Choose the Google account you use with Folio.');
  busy = true;
  try {
    let after;
    for (;;) {
      const query = { from: [{ collectionId: 'entries' }], select: { fields: [{ fieldPath: '__name__' }] }, orderBy: [{ field: { fieldPath: '__name__' } }], limit: pageSize };
      if (after) query.startAt = { values: [{ referenceValue: after }], before: false };
      const docs = (await firestore('POST', userPath() + ':runQuery', { structuredQuery: query })).map(result => result.document).filter(Boolean);
      for (let index = 0; index < docs.length; index += commitSize) {
        await firestore('POST', documents() + ':commit', { writes: docs.slice(index, index + commitSize).map(doc => ({ delete: doc.name })) });
      }
      if (docs.length < pageSize) break;
      after = docs.at(-1).name;
    }
    await firestore('POST', documents() + ':commit', { writes: [{ delete: userPath() + '/meta/keyring' }] });
    await authRequest(identityApi + 'accounts:delete', { idToken: data.idToken });
  } finally {
    busy = false;
  }
  await clearDevice();
}

// Reads journals that earlier versions of Folio synced to Google Drive.
function driveToken() {
  const oauth = window.google?.accounts?.oauth2;
  if (!oauth) return Promise.reject(new Error('Google sign-in is loading. Check your connection and try again.'));
  return new Promise((resolve, reject) => {
    oauth.initTokenClient({
      client_id: config.googleClientId,
      scope: driveScope,
      callback(response) {
        if (!response.access_token || !oauth.hasGrantedAllScopes(response, driveScope)) reject(new Error('Google Drive access was declined.'));
        else resolve(response.access_token);
      },
      error_callback() { reject(new Error('Google sign-in was closed or blocked. Allow the popup and try again.')); }
    }).requestAccessToken({ prompt: 'select_account' });
  });
}
export async function importFromDrive() {
  needsUnlock();
  await prepareGoogle();
  const access = await driveToken();
  const drive = async path => {
    const response = await fetch('https://www.googleapis.com' + path, { cache: 'no-store', signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + access } });
    if (!response.ok) throw new Error('Google Drive returned an error (' + response.status + ').');
    return response.json();
  };
  const ids = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ spaces: 'appDataFolder', q: "name contains 'folio-v1-'", pageSize: '1000', fields: 'nextPageToken,files(id)' });
    if (pageToken) params.set('pageToken', pageToken);
    const result = await drive('/drive/v3/files?' + params);
    ids.push(...(result.files ?? []).map(file => file.id));
    pageToken = result.nextPageToken;
  } while (pageToken);
  if (!ids.length) throw new Error('No earlier Folio history was found in this Google account\'s Drive.');
  const records = [];
  for (let index = 0; index < ids.length; index += 8) {
    const batches = await Promise.all(ids.slice(index, index + 8).map(id => drive('/drive/v3/files/' + encodeURIComponent(id) + '?alt=media')));
    for (const batch of batches) if (batch?.schema === 1 && Array.isArray(batch.records)) records.push(...batch.records);
  }
  return importRows(latest(records.filter(valid)));
}
export function csv(rows) {
  const safelyQuote = value => {
    let text = String(value);
    if (/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return ['Date,Type,Description,Category,Amount,Currency,Note', ...rows.map(row =>
    [row.date, row.type, row.description, row.category, (row.amount / 100).toFixed(2), row.currency, row.note].map(safelyQuote).join(',')
  )].join('\r\n');
}
