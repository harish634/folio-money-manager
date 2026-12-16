const prefix = 'folio-v1:' + new URL('./', import.meta.url).pathname + ':';
const operation = 'operation:';
const week = 7 * 24 * 60 * 60 * 1000;
const scope = 'https://www.googleapis.com/auth/drive.appdata';
const api = 'https://www.googleapis.com';
function read(key, fallback = '') {
  const stored = localStorage.getItem(prefix + key);
  if (stored !== null) return stored;
  if (key === 'client' && location.origin === 'https://harish634.github.io') {
    return document.querySelector('meta[name="folio-google-client-id"]')?.content ?? fallback;
  }
  return fallback;
}
const write = (key, value) => localStorage.setItem(prefix + key, value);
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
function valid(row) {
  return row && typeof row.id === 'string' && typeof row.version === 'string' && Number.isFinite(row.updated) &&
    (row.deleted === true || (['income', 'expense'].includes(row.type) && currencies.includes(row.currency) &&
      Number.isSafeInteger(row.amount) && row.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
      ['description', 'category', 'note'].every(key => typeof row[key] === 'string')));
}
export function pending() {
  const rows = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix + operation)) continue;
    const row = JSON.parse(localStorage.getItem(key));
    if (valid(row)) rows.push(row);
  }
  return rows;
}
export function save(fields, previous) {
  const version = crypto.randomUUID();
  const row = { ...fields, id: previous?.id ?? version, version, updated: Math.max(Date.now(), (previous?.updated ?? 0) + 1) };
  if (!valid(row)) throw new Error('Check the amount, date and transaction details.');
  write(operation + version, JSON.stringify(row));
}
let token = '';
let expires = 0;
let owner = '';
let archive = [];
let loaded = false;
let busy = false;
const fileCache = new Map();
export const drive = {
  get archive() { return archive; },
  get loaded() { return loaded; },
  get busy() { return busy; },
  get authorized() { return Boolean(token) && Date.now() < expires; },
  get due() { return Date.now() - Number(read('lastSync', 0)) >= week; }
};
let gisLoading;
export function prepareGoogle() {
  if (window.google?.accounts?.oauth2 || gisLoading) return;
  const script = document.createElement('script');
  script.src = 'https://accounts.google.com/gsi/client';
  script.async = true;
  script.onerror = () => { gisLoading = false; script.remove(); };
  gisLoading = true;
  document.head.append(script);
}
export function authorize() {
  const oauth = window.google?.accounts?.oauth2;
  if (!oauth) {
    prepareGoogle();
    return Promise.reject(new Error('Google sign-in is loading. Check your connection and try again.'));
  }
  return new Promise((resolve, reject) => {
    const client = oauth.initTokenClient({
      client_id: read('client').trim(),
      scope,
      login_hint: read('email') || undefined,
      callback(response) {
        if (!response.access_token || !oauth.hasGrantedAllScopes(response, scope)) {
          reject(new Error('Google Drive access was declined or could not be granted.'));
          return;
        }
        token = response.access_token;
        expires = Date.now() + Math.max(0, Number(response.expires_in) - 30) * 1000;
        resolve();
      },
      error_callback() { reject(new Error('Google sign-in was closed or blocked. Allow the sign-in popup and try again.')); }
    });
    client.requestAccessToken({ prompt: read('owner') ? '' : 'select_account' });
  });
}
async function request(path, options = {}) {
  const response = await fetch(api + path, {
    ...options, cache: 'no-store', signal: AbortSignal.timeout(20000),
    headers: { ...options.headers, Authorization: 'Bearer ' + token }
  });
  if (response.status === 401) {
    token = '';
    throw new Error('Google authorization expired. Reconnect Drive to continue.');
  }
  if (!response.ok) throw new Error('Google Drive returned an error (' + response.status + '). Pending changes stay on this device.');
  return response.json();
}
function download(id) {
  return request('/drive/v3/files/' + encodeURIComponent(id) + '?alt=media');
}
async function refresh() {
  const { user } = await request('/drive/v3/about?fields=user(permissionId,emailAddress)');
  if (!user?.permissionId) throw new Error('Google Drive did not identify the signed-in account.');
  if (read('owner') && read('owner') !== user.permissionId) {
    token = '';
    throw new Error('Choose the Google account already linked to this device.');
  }
  if (owner !== user.permissionId) fileCache.clear();
  owner = user.permissionId;
  write('owner', owner);
  write('email', user.emailAddress ?? '');
  const files = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ spaces: 'appDataFolder', q: "name contains 'folio-v1-'", pageSize: '1000', fields: 'nextPageToken,files(id)' });
    if (pageToken) params.set('pageToken', pageToken);
    const result = await request('/drive/v3/files?' + params);
    files.push(...(result.files ?? []));
    pageToken = result.nextPageToken;
  } while (pageToken);
  for (let index = 0; index < files.length; index += 8) {
    await Promise.all(files.slice(index, index + 8).map(async ({ id }) => {
      if (!fileCache.has(id)) fileCache.set(id, validateBatch(await download(id)));
    }));
  }
  archive = latest(files.flatMap(({ id }) => fileCache.get(id)));
  loaded = true;
}
function validateBatch(batch) {
  if (batch?.schema !== 1 || !Array.isArray(batch.records) || !batch.records.every(valid)) {
    throw new Error('A Folio archive could not be read. Pending changes stay on this device.');
  }
  return batch.records;
}
async function upload(rows) {
  const boundary = 'folio_' + crypto.randomUUID();
  const payload = JSON.stringify({ schema: 1, records: rows });
  const metadata = { name: 'folio-v1-' + dateKey() + '-' + crypto.randomUUID() + '.json', parents: ['appDataFolder'], mimeType: 'application/json' };
  const body = [
    '--' + boundary, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata),
    '--' + boundary, 'Content-Type: application/json; charset=UTF-8', '', payload, '--' + boundary + '--', ''
  ].join('\r\n');
  const { id } = await request('/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body
  });
  const confirmed = await download(id);
  if (JSON.stringify(confirmed) !== payload) throw new Error('The uploaded archive could not be verified. Try syncing again.');
  const records = validateBatch(confirmed);
  fileCache.set(id, records);
  archive = latest([...archive, ...records]);
}
export async function sync(mode, { testDue = false } = {}) {
  if (busy) return;
  busy = true;
  try {
    if (!drive.authorized) {
      if (mode === 'auto') return;
      await authorize();
    }
    await refresh();
    if (mode === 'history' || (mode === 'auto' && !drive.due && !testDue)) return;
    const snapshot = pending();
    const known = new Map(archive.map(row => [row.id, row]));
    const winners = latest([...archive, ...snapshot]);
    const changes = winners.filter(row => known.get(row.id)?.version !== row.version);
    if (changes.length) {
      await upload(changes);
    }
    for (const row of snapshot) localStorage.removeItem(prefix + operation + row.version);
    if (snapshot.length) write('lastSync', Date.now());
    return snapshot.length ? 'Synced to Google Drive.' : 'Drive history is up to date.';
  } finally {
    busy = false;
  }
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


