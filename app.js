import { config } from './config.js';
import {
  account, categoryNames, changePassphrase, csv, currencies, dateKey, deleteAccount, disableEncryption, enableEncryption, importBackup,
  importFromDrive, joinWithPassphrase, keepStorage, latest, loadPending, lock, migrateLegacy, pending, prefs, prepareGoogle, recoverWithCode,
  replaceRecoveryCode, restore, save, signIn, signOut, sync, unlock, useGuestMode, watchChanges,
  disableFingerprint, enableFingerprint, fingerprintRequest, resumeUnlock, sessionPrefs, unlockWithFingerprint
} from './ledger.js';
import { createFingerprintKey, fingerprintAvailable, fingerprintSecret, forgetPasskey } from './fingerprint.js';

const main = document.querySelector('main');
const editor = document.querySelector('#editor');
const form = document.querySelector('#entry-form');
const toastBox = document.querySelector('#toast');
const palette = ['#7255df', '#a589f2', '#f3a882', '#53bca1', '#6785df', '#dd76a0', '#d4a14c', '#8781a0'];
const symbols = ['◇', '▣', '⌂', '↗', '☆', '+', '✦', '•'];
const names = { overview: 'Overview', transactions: 'Transactions', categories: 'Categories', settings: 'Settings' };
const subtitles = { overview: 'A clear view of where your money goes.', transactions: 'Find, review and update your entries.', categories: 'Explore what you spend, category by category.', settings: 'Manage your account, currency, exports and privacy.' };
const today = () => dateKey();
let month = today().slice(0, 7);
let followCurrentMonth = true;
let typeFilter = '';
let categoryFilter = '';
let query = '';
let editing;
let toastTimer;
let installEvent;
let cloudError = '';
// Upload changes this long after the last edit, so a burst of edits uploads together.
const syncDelay = 8000;
const retryDelay = 5 * 60 * 1000;
// Check the account for changes from other devices this often while Folio is open.
const pullEvery = 5 * 60 * 1000;
let lastPull = 0;
// Settings shows the account deletion step.
let deleting = false;
let syncTimer;
let autoSyncAfter = 0;
let updateWorker;
let updateRequested = false;
const lockDelay = 5 * 60 * 1000;
let unlocked = false;
let lastActivity = Date.now();
// When this tab last saved its activity time to sessionStorage, so a reload knows it.
let activitySaved = 0;
let fingerprintSupported = false;
let unlockAfter = 0;
let failedUnlocks = 0;
// The lock encrypts the journal. Locks set up before encryption existed only hide the screen.
const lockEnabled = () => account.encrypted || Boolean(prefs.read('privacyLock'));
const locked = () => lockEnabled() && !unlocked;
const passphraseLength = 10;
// Which form the lock screen and the "open your encrypted journal" card show.
let unlockWith = 'passphrase';
let joinWith = 'passphrase';
const themes = ['System', 'Light', 'Dark', 'Ocean'];
const applyTheme = () => {
  document.documentElement.dataset.theme = prefs.read('theme', 'System').toLowerCase();
  const meta = document.querySelector('meta[name="theme-color"]');
  const theme = document.documentElement.dataset.theme;
  meta.content = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches) ? '#181627' :
    theme === 'ocean' ? '#eef8fa' : '#f7f7fc';
};
async function passphraseHash(passphrase, salt) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', salt: encoder.encode(salt), iterations: 600000, hash: 'SHA-256'
  }, key, 256);
  return Array.from(new Uint8Array(bits), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function matchesPassphrase(passphrase) {
  const [salt, hash] = prefs.read('privacyLock').split('.');
  return Boolean(hash) && await passphraseHash(passphrase, salt) === hash;
}
// Records activity. While unlocked, a reload within five minutes of it keeps Folio open.
function markActive(now = Date.now()) {
  lastActivity = now;
  if (!unlocked || !lockEnabled() || now - activitySaved < 10000) return;
  activitySaved = now;
  sessionPrefs.write('activeAt', String(now));
}
function lockApp() {
  if (!lockEnabled()) return;
  sessionPrefs.forget('activeAt');
  activitySaved = 0;
  unlocked = false;
  unlockWith = 'passphrase';
  lock();
  if (editor.open) editor.close();
  form.reset();
  editing = undefined;
  toast('');
  render();
}
// Loads this device's pending changes and synced history into memory.
async function openJournal() {
  await loadPending();
  const moved = await migrateLegacy();
  await restore();
  if (moved) toast(moved + (moved === 1 ? ' transaction' : ' transactions') + ' from earlier versions of Folio ' + (moved === 1 ? 'is' : 'are') +
    (account.signedIn ? ' ready to sync to your account.' : ' saved on this device. Sign in to keep them in your account.'));
}
const importSummary = ({ added, skipped, invalid }) => 'Imported ' + added + (added === 1 ? ' transaction' : ' transactions') + '.' +
  (skipped ? ' ' + skipped + ' already in your journal.' : '') + (invalid ? ' ' + invalid + ' could not be read.' : '');
let googleHandler;
let googleReady = false;
// Shows Google's sign-in button in each [data-google] element on the page.
async function mountGoogleButtons() {
  const targets = [...main.querySelectorAll('[data-google]')];
  if (!targets.length || !account.configured) return;
  try {
    await prepareGoogle();
  } catch (error) {
    targets.forEach(target => { target.textContent = error.message; });
    return;
  }
  const id = window.google?.accounts?.id;
  if (!id) return;
  if (!googleReady) {
    id.initialize({ client_id: config.googleClientId, callback: response => googleHandler?.(response.credential), ux_mode: 'popup', auto_select: false });
    googleReady = true;
  }
  const theme = document.documentElement.dataset.theme;
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  for (const target of targets) {
    if (!target.isConnected || target.childElementCount) continue;
    const confirming = target.dataset.google === 'delete';
    googleHandler = confirming ? confirmDelete : completeSignIn;
    id.renderButton(target, {
      type: 'standard', theme: dark ? 'filled_black' : 'outline', size: 'large', shape: 'pill',
      text: confirming ? 'continue_with' : 'signin_with', width: Math.max(220, Math.min(320, target.clientWidth || 300))
    });
  }
}
async function completeSignIn(credential) {
  try {
    const user = await signIn(credential);
    cloudError = '';
    lastPull = 0;
    if (page() === 'settings') render();
    else location.hash = 'overview';
    render();
    toast('Signed in as ' + (user?.email || 'your Google account') + '.');
    await runSync('manual');
  } catch (error) {
    render();
    toast(error.message);
  }
}
async function confirmDelete(credential) {
  if (!confirm('Delete your Folio account and every entry in it, on all your devices? This can\'t be undone.')) return;
  try {
    await deleteAccount(credential);
    deleting = false;
    cloudError = '';
    window.google?.accounts?.id?.disableAutoSelect?.();
    location.hash = '';
    render();
    toast('Your Folio account and its entries were deleted.');
  } catch (error) {
    render();
    toast(error.message);
  }
}
const welcome = () => '<section class="card lock-card welcome-card"><span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>' +
  '<h1>Welcome to Folio</h1><p>Your private spending and income journal. Sign in to keep it safe in your account and use it on all your devices.</p>' +
  '<div class="google-button" data-google="sign-in"></div><button type="button" class="plain" data-action="guest">Use without an account</button>' +
  '<p class="fine">Without an account, your journal stays only in this browser. By signing in, you agree to the <a href="./terms.html">Terms</a> ' +
  'and the <a href="./privacy.html">Privacy policy</a>.</p></section>';
function accountCard() {
  const head = '<section class="card"><div class="section-head"><h2>Account</h2><span class="badge">';
  const count = latest(pending()).length;
  const waiting = count + (count === 1 ? ' change' : ' changes');
  const links = '<p><a class="plain" href="./privacy.html">Privacy policy</a> · <a class="plain" href="./terms.html">Terms</a></p>';
  const error = cloudError ? '<p role="status" class="negative">' + esc(cloudError) + '</p>' : '';
  if (!account.configured) {
    return head + 'Not set up</span></div><p>Sign-in isn\'t set up on this copy of Folio, so your journal is saved only in this browser. ' +
      'To add accounts, follow "Set up accounts" in the README.</p>' + links + '</section>';
  }
  const user = account.user;
  if (user) {
    const last = Number(prefs.read('lastSync', 0));
    return head + (account.busy ? 'Syncing…' : 'Signed in') + '</span></div><p><strong>' + esc(user.name || user.email) + '</strong><br>' + esc(user.email) + '</p>' +
      '<p>' + (count ? waiting + ' waiting to sync.' : 'Everything on this device is in your account.') + (last ? '<br>Last upload ' + new Date(last).toLocaleString() + '.' : '') +
      '</p><p>While Folio is open and online, it syncs your journal with your account. A copy stays on this device for offline use.</p>' + error +
      '<div class="actions"><button class="button primary" data-action="sync"' + (account.busy ? ' disabled' : '') + '>' + (account.busy ? 'Syncing…' : 'Sync now') +
      '</button><button class="button" data-action="sign-out">Sign out</button></div>' +
      (deleting ? '<div class="danger-zone"><p><strong>Delete your account?</strong> This permanently deletes your Folio account and every entry in it, on all your devices. ' +
        'Export your journal first if you want a copy. To confirm, continue with Google.</p><div class="google-button" data-google="delete"></div>' +
        '<div class="actions"><button type="button" class="button" data-action="cancel-delete">Cancel</button></div></div>' :
        '<p><button type="button" class="plain danger-link" data-action="delete-account">Delete account…</button></p>') + links + '</section>';
  }
  if (account.expired) {
    return head + 'Sign in needed</span></div><p>Your sign-in has ended. Sign in again with the same Google account to sync ' + (count ? 'your ' + waiting : 'your journal') + '.</p>' +
      '<div class="google-button" data-google="sign-in"></div><div class="actions"><button class="button" data-action="sign-out">Sign out</button></div>' + links + '</section>';
  }
  return head + 'This device only</span></div><p>Your journal is saved only in this browser. Sign in to keep it in your account and use it on your other devices.' +
    (count ? ' Your ' + waiting + ' will be added to your account.' : '') + '</p>' + error + '<div class="google-button" data-google="sign-in"></div>' + links + '</section>';
}
function updateSideStatus() {
  const count = pending().length;
  document.querySelector('#side-title').textContent = account.user?.name || 'Account';
  document.querySelector('#side-status').textContent = account.signedIn ? (account.busy ? 'Syncing…' : count ? count + ' waiting to sync' : 'Synced') :
    account.expired ? 'Sign in again' : 'This device only';
}
const wrongSecret = error => error?.code === 'wrong-secret';
function showRecoveryCode(code) {
  const dialog = document.querySelector('#recovery');
  dialog.querySelector('#recovery-code').textContent = code;
  dialog.querySelector('#recovery-saved').checked = false;
  dialog.showModal();
}
const currency = () => prefs.read('currency', 'INR');
const formatter = (compact) => new Intl.NumberFormat(undefined, {
  style: 'currency', currency: currency(), notation: compact ? 'compact' : 'standard', maximumFractionDigits: compact ? 1 : 2,
  minimumFractionDigits: compact ? 0 : 2
});
const money = (value, compact = false) => formatter(compact).format(value / 100);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const page = () => Object.hasOwn(names, location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
const isDemo = () => prefs.read('demo', 'yes') === 'yes';
const monthAt = (offset, anchor = today().slice(0, 7)) => {
  const [year, number] = anchor.split('-').map(Number);
  return dateKey(new Date(year, number - 1 + offset, 1)).slice(0, 7);
};
const monthText = (key, short = false) => new Intl.DateTimeFormat(undefined, { month: short ? 'short' : 'long', ...(short ? {} : { year: 'numeric' }) }).format(new Date(key + '-01T12:00:00'));
const dateText = key => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(key + 'T12:00:00'));
function periodDescription(key) {
  if (!key) return 'All time';
  const [year, number] = key.split('-').map(Number);
  const last = new Date(year, number, 0).getDate();
  return dateText(key + '-01') + ' – ' + dateText(key + '-' + last);
}
const sum = rows => rows.reduce((total, row) => total + row.amount, 0);
const byType = (rows, type) => rows.filter(row => row.type === type);
const allReal = () => latest([...account.history, ...pending()]).filter(row => !row.deleted);
function demoRows() {
  const specs = [
    ['Payroll', 'Salary', 78250, 1, 'income'], ['Studio project', 'Freelance', 6200, 8, 'income'],
    ['Apartment rent', 'Home & bills', 19200, 2], ['Green Market', 'Food & groceries', 2840, 14],
    ['Coffee and lunch', 'Food & groceries', 860, 12], ['Metro pass', 'Transport', 1150, 13],
    ['Weekend movie', 'Entertainment', 780, 11], ['Corner Grocer', 'Food & groceries', 3420, 7],
    ['Everyday essentials', 'Shopping', 4210, 10], ['Electricity', 'Home & bills', 1760, 6],
    ['Ride home', 'Transport', 660, 9], ['Streaming', 'Entertainment', 550, 5]
  ];
  return Array.from({ length: 6 }, (_, index) => specs.map(([description, category, value, day, type = 'expense'], item) => ({
    id: 'demo-' + index + '-' + item, currency: currency(), description, category, note: '', type,
    amount: Math.round(value * 100 * ([1, .84, 1.13, .91, .74, .92][index]) * (currency() === 'INR' ? 1 : .014)),
    date: monthAt(-index) + '-' + String(index === 0 ? Math.min(day, Number(today().slice(-2))) : day).padStart(2, '0')
  }))).flat();
}
function rowsForView() {
  return (isDemo() ? demoRows() : allReal()).filter(row => row.currency === currency()).sort((a, b) => b.date.localeCompare(a.date) || (b.updated ?? 0) - (a.updated ?? 0));
}
function color(name) {
  return palette[Math.max(0, categoryNames.expense.indexOf(name)) % palette.length];
}
function grouped(rows) {
  const totals = new Map();
  for (const row of byType(rows, 'expense')) totals.set(row.category, (totals.get(row.category) ?? 0) + row.amount);
  return [...totals].sort((a, b) => b[1] - a[1]);
}
function months(rows) {
  const keys = new Set(Array.from({ length: 12 }, (_, i) => monthAt(-i)));
  rows.forEach(row => keys.add(row.date.slice(0, 7)));
  if (month) keys.add(month);
  return '<option value="">All time</option>' + [...keys].sort().reverse().map(key =>
    '<option value="' + key + '"' + (key === month ? ' selected' : '') + '>' + monthText(key) + '</option>').join('');
}
function top(current, rows) {
  return '<header class="top"><div><h1>' + names[current] + '</h1><p>' + (current === 'settings' ? subtitles[current] : periodDescription(month)) + '</p></div><div class="actions">' +
    (current !== 'settings' ? '<select class="period" id="period" aria-label="Reporting period">' + months(rows) + '</select><button class="button primary" data-action="add"><span aria-hidden="true">＋</span> Add transaction</button>' : '') + '</div></header>';
}
function metric(label, amount, style, icon, caption) {
  return '<article class="metric ' + style + '"><span class="metric-icon" aria-hidden="true">' + icon + '</span><div class="metric-label">' + label +
    '</div><strong>' + money(amount) + '</strong><p>' + caption + '</p></article>';
}
function breakdown(rows) {
  const groups = grouped(rows);
  const total = sum(byType(rows, 'expense'));
  let cursor = 0;
  const gradient = groups.map(([name, amount]) => {
    const start = cursor;
    cursor += 100 * amount / total;
    return color(name) + ' ' + start + '% ' + cursor + '%';
  });
  const list = groups.slice(0, 5).map(([name, amount]) => '<button class="category-item" data-category="' + esc(name) + '"><span><i class="dot" style="--color:' + color(name) +
    '"></i>' + esc(name) + '</span><strong>' + Math.round(100 * amount / total) + '%</strong></button>').join('');
  return '<section class="card"><div class="section-head"><div><h2>Spending mix</h2><p>Expenses by category</p></div><a class="plain" href="#categories">Explore ›</a></div><div class="breakdown">' +
    '<div class="donut"' + (gradient.length ? ' style="--donut:conic-gradient(' + gradient.join(',') + ')"' : '') + '><span><strong>' + money(total, true) +
    '</strong>Total spent</span></div><div class="category-list">' + (list || '<p class="muted">No expenses in this period.</p>') + '</div></div></section>';
}
function cashflow(rows) {
  const anchor = month || (rows[0]?.date.slice(0, 7) ?? today().slice(0, 7));
  const buckets = Array.from({ length: 6 }, (_, i) => {
    const key = monthAt(i - 5, anchor);
    const subset = rows.filter(row => row.date.startsWith(key));
    return { key, income: sum(byType(subset, 'income')), expense: sum(byType(subset, 'expense')) };
  });
  const maximum = Math.max(...buckets.flatMap(bucket => [bucket.income, bucket.expense]), 300);
  const step = 10 ** Math.max(0, Math.floor(Math.log10(maximum / 3)));
  const unit = Math.ceil(maximum / 3 / step) * step;
  const bars = buckets.map(({ key, income, expense }) => {
    const detail = monthText(key) + ' · Income ' + money(income) + ' · Spending ' + money(expense);
    return '<button class="chart-col" data-chart="' + esc(detail) + '" aria-label="' + esc(detail) + '"><span class="bar in" style="height:' +
      (income / (unit * 3) * 100) + '%"></span><span class="bar out" style="height:' + (expense / (unit * 3) * 100) + '%"></span></button>';
  }).join('');
  return '<section class="card"><div class="section-head"><div><h2>Cash flow</h2><p>Income and spending over six months</p></div><div class="legend"><span><i class="dot"></i>Income</span><span><i class="dot" style="--color:#cfc3ff"></i>Spending</span></div></div>' +
    '<div class="cash-chart"><div class="scale" aria-hidden="true">' + [3, 2, 1, 0].map(n => '<span>' + money(unit * n, true) + '</span>').join('') +
    '</div><div class="plot">' + bars + '</div><div class="chart-labels" aria-hidden="true">' + buckets.map(item => '<span>' + monthText(item.key, true) + '</span>').join('') +
    '</div></div><div class="chart-detail" aria-live="polite"></div></section>';
}
function transaction(row) {
  const index = Math.max(0, categoryNames.expense.indexOf(row.category));
  return '<button class="transaction" data-entry="' + esc(row.id) + '"><span class="entry-name"><span class="tx-icon" style="--tile:' + color(row.category) + '30" aria-hidden="true">' +
    (row.type === 'income' ? '↙' : symbols[index]) + '</span><span>' + esc(row.description) + '</span></span><span class="tx-cat">' + esc(row.category) +
    '</span><span class="tx-date">' + dateText(row.date) + '</span><span class="tx-amount ' + (row.type === 'income' ? 'positive' : '') + '">' +
    money(row.type === 'income' ? row.amount : -row.amount) + '</span></button>';
}
const transactionList = rows => rows.length ? rows.map(transaction).join('') : '<p class="empty">No matching transactions.</p>';
function overview(rows, period) {
  const income = sum(byType(period, 'income'));
  const expense = sum(byType(period, 'expense'));
  const caption = month ? monthText(month) : 'All time';
  return '<div class="summary">' + metric('Net cash flow', income - expense, 'hero', '≈', caption) + metric('Income', income, 'income', '↙', caption) +
    metric('Expenses', expense, 'expense', '↗', caption) + '</div><div class="grid">' + cashflow(rows) + breakdown(period) +
    '</div><section class="card full"><div class="section-head"><div><h2>Recent transactions</h2><p>' + caption + '</p></div><a class="plain" href="#transactions">View all ›</a></div>' +
    transactionList(period.slice(0, 5)) + '</section>';
}
function options(list, selected) {
  return list.map(value => '<option value="' + esc(value) + '"' + (value === selected ? ' selected' : '') + '>' + esc(value) + '</option>').join('');
}
function filtered(period) {
  const needle = query.toLocaleLowerCase().trim();
  return period.filter(row => (!typeFilter || row.type === typeFilter) && (!categoryFilter || row.category === categoryFilter) &&
    [row.description, row.note, row.category].some(value => value.toLocaleLowerCase().includes(needle)));
}
function transactions(period) {
  const filters = [...new Set([...categoryNames.expense, ...categoryNames.income, ...period.map(row => row.category)])];
  return '<section class="card"><div class="section-head"><div><h2>Journal</h2><p id="result-count"></p></div><button class="button" data-action="csv-filtered">↓ Export results</button></div>' +
    '<div class="filters"><input id="search" type="search" aria-label="Search transactions" placeholder="Search transactions" value="' + esc(query) + '">' +
    '<select id="type-filter" aria-label="Transaction type"><option value="">All types</option><option value="expense"' + (typeFilter === 'expense' ? ' selected' : '') +
    '>Expense</option><option value="income"' + (typeFilter === 'income' ? ' selected' : '') + '>Income</option></select><select id="category-filter" aria-label="Transaction category">' +
    '<option value="">All categories</option>' + options(filters, categoryFilter) + '</select></div><div id="results"></div></section>';
}
function categoryPage(period) {
  const total = sum(byType(period, 'expense'));
  const groups = grouped(period);
  return '<div class="grid">' + breakdown(period) + '<section class="card"><div class="section-head"><div><h2>Category totals</h2><p>Select a category to see its entries.</p></div></div>' +
    (groups.length ? groups.map(([name, amount]) => '<div class="category-detail"><button class="category-item" data-category="' + esc(name) + '">' +
      esc(name) + '</button><strong>' + money(amount) + '</strong><div class="track" aria-hidden="true"><span style="width:' + (amount / total * 100) +
      '%;--color:' + color(name) + '"></span></div></div>').join('') : '<p class="empty">Add an expense to start tracking categories.</p>') + '</section></div>';
}
function settings() {
  return '<div class="settings">' + joinCard() + accountCard() +
    '<section class="card"><div class="section-head"><h2>Preferences &amp; export</h2></div><label>Display and entry currency<select id="currency">' +
    options(currencies, currency()) + '</select></label><p>Each transaction keeps its original currency. The dashboard shows one currency at a time.</p>' +
    '<label>Theme<select id="theme">' + options(themes, prefs.read('theme', 'System')) + '</select></label><div class="actions">' +
    '<button class="button" data-action="csv-all">↓ Export all CSV</button><button class="button" data-action="json">↓ Export JSON</button>' +
    '<button class="button" data-action="import">↑ Import JSON</button><input type="file" id="import-file" accept=".json,application/json" hidden>' +
    (account.configured ? '<button class="button" data-action="drive-import">↑ Import from Google Drive</button>' : '') + '</div>' +
    '<p>Import a Folio JSON export to restore it. Import from Google Drive brings in a journal synced by earlier versions of Folio. Entries already in your journal are skipped.</p><div class="actions"><button class="button" data-action="demo">' +
    (isDemo() ? 'Exit sample mode' : 'Explore sample data') + '</button>' + (installEvent ? '<button class="button" data-action="install">Install app</button>' : '') +
    '</div><p>To install manually, use Add to Home Screen or Install in your mobile browser menu.</p></section>' + lockCard() + '</div>';
}
const passwordField = (label, name, autocomplete, required = true, minimum = 0) => '<label>' + label + '<input name="' + name + '" type="password" maxlength="128"' +
  (required ? ' required' : '') + (minimum ? ' minlength="' + minimum + '"' : '') + ' autocomplete="' + autocomplete + '"></label>';
const newPassphraseFields = (required = true) => passwordField('New passphrase', 'next', 'new-password', required, passphraseLength) +
  passwordField('Confirm new passphrase', 'confirm', 'new-password', required, passphraseLength);
const recoveryFields = () => '<label>Recovery key<input name="code" required maxlength="60" autocomplete="off" autocapitalize="characters" spellcheck="false" ' +
  'placeholder="XXXX-XXXX-XXXX-…"></label>' + newPassphraseFields();
function lockCard() {
  const head = '<section class="card"><div class="section-head"><h2>Privacy lock</h2><span class="badge">';
  if (account.encrypted) {
    return head + 'On · Encrypted</span></div><p>Your journal is encrypted on this device and in your account. Folio asks for your passphrase' +
      (account.fingerprint ? ' or fingerprint' : '') + ' when it opens and after five minutes without activity. Reloading the page doesn\'t lock it.</p>' +
      '<form id="lock-settings">' + passwordField('Current passphrase', 'passphrase', 'current-password') +
      '<p>To change your passphrase, also enter a new one.</p>' + newPassphraseFields(false) +
      '<div class="actions"><button class="button" name="intent" value="change">Change passphrase</button><button class="button" name="intent" value="recovery">New recovery key</button>' +
      '<button class="button" name="intent" value="off">Turn off lock</button><button type="button" class="button primary" data-action="lock">Lock now</button></div></form>' +
      fingerprintPart() + '</section>';
  }
  if (lockEnabled()) {
    return head + 'On</span></div><p>This lock hides Folio but doesn\'t encrypt your entries. To encrypt them, turn the lock off, then turn it on again.</p>' +
      '<form id="lock-settings">' + passwordField('Current passphrase', 'passphrase', 'current-password') +
      '<div class="actions"><button class="button" name="intent" value="off">Turn off lock</button><button type="button" class="button primary" data-action="lock">Lock now</button></div></form></section>';
  }
  if (account.joinable) {
    return head + 'Off</span></div><p>Your account\'s journal already has a passphrase. Enter it under Open your encrypted journal.</p></section>';
  }
  return head + 'Off</span></div><p>Set a passphrase to encrypt your journal on this device and in your account. Folio then asks for it when it opens and after five minutes without activity.</p>' +
    '<p>Use at least ' + passphraseLength + ' characters. A few random words work well. You\'ll also get a recovery key. If you forget the passphrase and lose the recovery key, nobody can open your entries, including you.</p>' +
    '<form id="lock-settings">' + passwordField('Create a passphrase', 'passphrase', 'new-password', true, passphraseLength) +
    passwordField('Confirm passphrase', 'confirm', 'new-password', true, passphraseLength) +
    '<div class="actions"><button class="button primary" name="intent" value="on">Turn on lock</button></div></form></section>';
}
function fingerprintPart() {
  if (account.fingerprint) {
    return '<div class="fingerprint-row"><h3>Fingerprint unlock</h3><p>On for this device. Folio opens with your fingerprint or screen lock instead of your passphrase.</p>' +
      '<div class="actions"><button type="button" class="button" data-action="fingerprint-off">Turn off fingerprint unlock</button></div></div>';
  }
  if (!fingerprintSupported) return '';
  return '<div class="fingerprint-row"><h3>Fingerprint unlock</h3><p>Open Folio on this device with your fingerprint or screen lock instead of typing your passphrase. ' +
    'Your passphrase and recovery key still work.</p><div class="actions"><button type="button" class="button" data-action="fingerprint-on">Turn on fingerprint unlock</button></div></div>';
}
// Shown on a device whose synced journal was encrypted by another device.
function joinCard() {
  if (!account.joinable) return '';
  const recovering = joinWith === 'recovery';
  return '<section class="card"><div class="section-head"><h2>Open your encrypted journal</h2><span class="badge">Encrypted</span></div>' +
    '<p>Your account\'s journal is encrypted. ' + (recovering ? 'Enter your recovery key and choose a new passphrase.' : 'Enter the passphrase you set on your other device.') +
    ' Folio will then encrypt this device\'s journal too.</p><form id="join-form" data-with="' + joinWith + '">' +
    (recovering ? recoveryFields() : passwordField('Passphrase', 'passphrase', 'current-password')) +
    '<div class="actions"><button class="button primary">Open journal</button><button type="button" class="button" data-action="join-with">' +
    (recovering ? 'Use passphrase instead' : 'Use recovery key instead') + '</button></div></form></section>';
}
function periodRows(rows) {
  return month ? rows.filter(row => row.date.startsWith(month)) : rows;
}
function renderResults(period = periodRows(rowsForView())) {
  const results = document.querySelector('#results');
  if (!results) return;
  const matches = filtered(period);
  results.innerHTML = transactionList(matches);
  document.querySelector('#result-count').textContent = matches.length + (matches.length === 1 ? ' transaction' : ' transactions');
}
function render() {
  const sidebar = document.querySelector('.sidebar');
  sidebar.hidden = locked();
  if (locked()) {
    const recovering = unlockWith === 'recovery' && account.encrypted;
    if (main.querySelector('#unlock-form[data-with="' + (recovering ? 'recovery' : 'passphrase') + '"]')) return;
    const fingerprint = account.fingerprint && !recovering;
    main.innerHTML = '<section class="card lock-card"><h1>Folio is locked</h1>' +
      (fingerprint ? '<button type="button" class="button primary" data-action="fingerprint-unlock">Unlock with fingerprint</button><p>Or enter your passphrase.</p>' :
        '<p>' + (recovering ? 'Enter your recovery key and choose a new passphrase.' : 'Enter your passphrase to open your journal.') + '</p>') +
      '<form id="unlock-form" data-with="' + (recovering ? 'recovery' : 'passphrase') + '">' +
      (recovering ? recoveryFields() : passwordField('Passphrase', 'passphrase', 'current-password')) +
      '<p id="unlock-error" role="status"></p><button class="button' + (fingerprint ? '' : ' primary') + '">' + (recovering ? 'Set passphrase and unlock' : 'Unlock Folio') + '</button>' +
      (account.encrypted ? '<button type="button" class="plain" data-action="unlock-with">' +
        (recovering ? 'Use your passphrase instead' : 'Forgot your passphrase? Use your recovery key') + '</button>' : '') + '</form></section>';
    return;
  }
  if (account.configured && !account.signedIn && !account.expired && !account.guest) {
    sidebar.hidden = true;
    if (!main.querySelector('.welcome-card')) {
      main.innerHTML = welcome();
      mountGoogleButtons();
    }
    return;
  }
  if (followCurrentMonth) month = today().slice(0, 7);
  const current = page();
  document.querySelectorAll('nav [data-page]').forEach(link => {
    if (link.dataset.page === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  updateSideStatus();
  const rows = rowsForView();
  const period = periodRows(rows);
  const notice = updateWorker ? '<div class="notice"><span>A new version of Folio is ready.</span><button data-action="update">Reload</button></div>' :
    isDemo() ? '<div class="notice"><span><strong>Sample data</strong> · Explore with example transactions</span><button data-action="demo">Exit sample mode</button></div>' :
    account.joinable && current !== 'settings' ? '<div class="notice"><span>Your account\'s journal is encrypted.</span><button data-action="go-settings">Enter passphrase</button></div>' :
    account.expired && current !== 'settings' ? '<div class="notice"><span>Your sign-in has ended.</span><button data-action="go-settings">Sign in again</button></div>' :
    account.signedIn && account.due && current !== 'settings' ? '<div class="notice"><span>Some changes haven\'t reached your account yet.</span><button data-action="sync">Sync now</button></div>' : '';
  main.innerHTML = top(current, rows) + notice + ({ overview: () => overview(rows, period), transactions: () => transactions(period),
    categories: () => categoryPage(period), settings })[current]();
  renderResults(period);
  mountGoogleButtons();
}
const fingerprintProblem = error => error?.name === 'NotAllowedError' ? 'The fingerprint check was cancelled or timed out. Try again, or use your passphrase.' :
  error?.name === 'InvalidStateError' ? 'This device already has a Folio passkey. Turn fingerprint unlock off and on again.' :
  error?.message || 'Fingerprint unlock didn\'t work. Use your passphrase.';
// quiet: the automatic prompt when Folio opens. If the browser refuses it, the button stays.
async function fingerprintUnlock({ quiet = false } = {}) {
  const request = fingerprintRequest();
  if (!request || !locked()) return;
  const report = message => {
    const box = main.querySelector('#unlock-error');
    if (box) box.textContent = message;
    else toast(message);
  };
  try {
    await unlockWithFingerprint(await fingerprintSecret(request));
  } catch (error) {
    if (!quiet) report(fingerprintProblem(error));
    return;
  }
  failedUnlocks = 0;
  unlockAfter = 0;
  unlocked = true;
  unlockWith = 'passphrase';
  markActive();
  render();
  scheduleSync();
}
function toast(message) {
  toastBox.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastBox.textContent = ''; }, 4600);
}
function fillCategories(selected) {
  const values = [...categoryNames[form.elements.type.value]];
  if (selected && !values.includes(selected)) values.push(selected);
  form.elements.category.innerHTML = options(values, selected);
}
function openEditor(row) {
  editing = row;
  form.reset();
  document.querySelector('#editor-title').textContent = row ? 'Edit transaction' : 'Add transaction';
  document.querySelector('#delete-entry').hidden = !row;
  document.querySelector('#delete-entry').style.display = row ? '' : 'none';
  document.querySelector('#amount-currency').textContent = row?.currency ?? currency();
  form.elements.date.value = row?.date ?? today();
  if (row) {
    for (const key of ['type', 'description', 'note']) form.elements[key].value = row[key];
    form.elements.amount.value = (row.amount / 100).toFixed(2);
  }
  fillCategories(row?.category);
  editor.showModal();
  form.elements.description.focus();
}
function exportFile(content, extension, mime, name = 'folio-' + today()) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name + '.' + extension;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
// Re-render after background work, unless the user is typing on the page.
function renderUnlessTyping() {
  const active = document.activeElement;
  if (main.contains(active) && active.matches('input, select, textarea')) return;
  render();
}
let lastEdit = 0;
async function runSync(mode) {
  if (locked() || account.busy || !account.signedIn) return false;
  if (mode === 'auto') {
    const waiting = pending().length > 0 && Date.now() - lastEdit >= syncDelay;
    if (account.joinable || document.hidden || Date.now() < autoSyncAfter || !(waiting || Date.now() - lastPull >= pullEvery)) return false;
  }
  if (!navigator.onLine) {
    if (mode !== 'auto') toast('Connect to the internet to sync.');
    return false;
  }
  cloudError = '';
  const result = sync();
  if (mode === 'auto') updateSideStatus();
  else {
    prefs.write('demo', 'no');
    render();
  }
  try {
    const message = await result;
    autoSyncAfter = 0;
    lastPull = Date.now();
    if (mode !== 'auto' && message) toast(message);
    return true;
  } catch (error) {
    cloudError = error.message;
    // Retry background syncs after a pause instead of every half minute.
    if (mode === 'auto') autoSyncAfter = Date.now() + retryDelay;
    if (mode !== 'auto' || ['passphrase', 'signed-out', 'conflict'].includes(error.code)) toast(cloudError);
    return false;
  } finally {
    if (mode === 'auto') renderUnlessTyping();
    else render();
  }
}
async function checkSchedule() {
  if (document.hidden || locked()) return;
  await runSync('auto');
}
// Upload soon after an edit.
function scheduleSync() {
  lastEdit = Date.now();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(checkSchedule, syncDelay);
  keepStorage();
}
main.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.entry) {
    const row = rowsForView().find(entry => entry.id === button.dataset.entry);
    if (isDemo()) toast('Sample entries are read-only. Add a transaction to start your own journal.');
    else if (row) openEditor(row);
    return;
  }
  if (button.dataset.category) {
    categoryFilter = button.dataset.category;
    typeFilter = 'expense';
    query = '';
    location.hash = 'transactions';
    render();
    return;
  }
  if (button.dataset.chart) {
    document.querySelector('.chart-detail').textContent = button.dataset.chart;
    return;
  }
  switch (button.dataset.action) {
    case 'add': openEditor(); break;
    case 'demo':
      prefs.write('demo', isDemo() ? 'no' : 'yes');
      render();
      break;
    case 'sync': await runSync('manual'); break;
    case 'update':
      updateRequested = true;
      if (updateWorker?.state === 'activated') location.reload();
      else updateWorker?.postMessage('skip-waiting');
      break;
    case 'lock': lockApp(); break;
    case 'fingerprint-unlock': await fingerprintUnlock(); break;
    case 'fingerprint-on':
      try {
        const key = await createFingerprintKey('Folio · ' + (account.user?.email || 'this device'));
        try {
          await enableFingerprint(key);
        } catch (error) {
          forgetPasskey(key.credential);
          throw error;
        }
        render();
        toast('Fingerprint unlock is on for this device.');
      } catch (error) {
        toast(fingerprintProblem(error));
      }
      break;
    case 'fingerprint-off':
      forgetPasskey(disableFingerprint());
      render();
      toast('Fingerprint unlock is off. If your device still lists a Folio passkey, you can delete it in its password manager.');
      break;
    case 'unlock-with':
      unlockWith = unlockWith === 'recovery' ? 'passphrase' : 'recovery';
      render();
      main.querySelector('#unlock-form input')?.focus();
      break;
    case 'join-with':
      joinWith = joinWith === 'recovery' ? 'passphrase' : 'recovery';
      render();
      main.querySelector('#join-form input')?.focus();
      break;
    case 'go-settings': location.hash = 'settings'; break;
    case 'guest':
      useGuestMode(true);
      render();
      break;
    case 'sign-out': {
      if (account.signedIn && pending().length && navigator.onLine) await runSync('manual');
      const left = latest(pending()).length;
      if (!confirm(left ? left + (left === 1 ? ' change hasn\'t' : ' changes haven\'t') + ' reached your account and will be lost. Sign out anyway?' :
        'Sign out? Folio removes your journal from this device. It stays in your account.')) break;
      try {
        await signOut();
      } catch (error) {
        toast(error.message);
        break;
      }
      window.google?.accounts?.id?.disableAutoSelect?.();
      cloudError = '';
      deleting = false;
      lastPull = 0;
      location.hash = '';
      render();
      toast('Signed out. Your journal stays in your account.');
      break;
    }
    case 'delete-account':
      deleting = true;
      render();
      break;
    case 'cancel-delete':
      deleting = false;
      render();
      break;
    case 'drive-import':
      try {
        const result = await importFromDrive();
        if (result.added) {
          prefs.write('demo', 'no');
          scheduleSync();
        }
        render();
        toast(importSummary(result));
      } catch (error) {
        toast(error.message);
      }
      break;
    case 'import': main.querySelector('#import-file')?.click(); break;
    case 'csv-filtered':
    case 'csv-all':
    case 'json': {
      if (account.signedIn && !account.loaded && !account.saved && !isDemo() && !confirm('Your journal hasn\'t loaded from your account yet. Export the entries currently available?')) return;
      const rows = button.dataset.action === 'csv-filtered' ? filtered(periodRows(rowsForView())) : allReal();
      if (!rows.length) { toast('There are no transactions to export.'); break; }
      if (button.dataset.action === 'json') exportFile(JSON.stringify({ schema: 1, transactions: rows }, null, 2), 'json', 'application/json');
      else exportFile('\uFEFF' + csv(rows), 'csv', 'text/csv;charset=utf-8');
      break;
    }
    case 'install':
      if (installEvent) {
        await installEvent.prompt();
        installEvent = undefined;
        render();
      }
      break;
  }
});
main.addEventListener('input', event => {
  if (event.target.id === 'search') {
    query = event.target.value;
    renderResults();
  }
});
main.addEventListener('change', async event => {
  const { id, value } = event.target;
  if (id === 'import-file') {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { toast('This file is too large to be a Folio export.'); return; }
    try {
      const { added, skipped, invalid } = await importBackup(await file.text());
      if (added) {
        prefs.write('demo', 'no');
        scheduleSync();
      }
      render();
      toast(importSummary({ added, skipped, invalid }));
    } catch (error) {
      render();
      toast(error.message || 'The file could not be imported.');
    }
    return;
  }
  if (id === 'period') { month = value; followCurrentMonth = month === today().slice(0, 7); }
  else if (id === 'type-filter') { typeFilter = value; renderResults(); return; }
  else if (id === 'category-filter') { categoryFilter = value; renderResults(); return; }
  else if (id === 'currency') prefs.write('currency', value);
  else if (id === 'theme') { prefs.write('theme', value); applyTheme(); return; }
  else return;
  render();
});
main.addEventListener('submit', async event => {
  const target = event.target;
  if (!['unlock-form', 'lock-settings', 'join-form'].includes(target.id)) return;
  event.preventDefault();
  const intent = event.submitter?.value;
  const { passphrase, confirm: confirmation, next, code } = Object.fromEntries(new FormData(target));
  const recovering = target.dataset.with === 'recovery';
  const buttons = [...target.querySelectorAll('button')];
  const report = message => {
    const status = target.querySelector('#unlock-error');
    if (status) status.textContent = message;
    else toast(message);
  };
  const newPassphraseProblem = (value, again) => !value || value.length < passphraseLength ?
    'Use at least ' + passphraseLength + ' characters for your passphrase.' : value !== again ? 'The new passphrases must match.' : '';
  if (target.id === 'unlock-form' && Date.now() < unlockAfter) { report('Wait a few seconds and try again.'); return; }
  buttons.forEach(button => { button.disabled = true; });
  try {
    if (target.id === 'unlock-form') {
      if (recovering) {
        const problem = newPassphraseProblem(next, confirmation);
        if (problem) { report(problem); return; }
        await recoverWithCode(code, next);
      } else if (account.encrypted) {
        await unlock(passphrase);
      } else if (!await matchesPassphrase(passphrase)) {
        throw Object.assign(new Error('Incorrect passphrase.'), { code: 'wrong-secret' });
      }
      failedUnlocks = 0;
      unlockAfter = 0;
      unlocked = true;
      unlockWith = 'passphrase';
      markActive();
      render();
      if (recovering) toast('Passphrase changed. Your recovery key still works.');
      scheduleSync();
      return;
    }
    if (target.id === 'join-form') {
      if (recovering) {
        const problem = newPassphraseProblem(next, confirmation);
        if (problem) { toast(problem); return; }
        await recoverWithCode(code, next);
      } else {
        await joinWithPassphrase(passphrase);
      }
      unlocked = true;
      joinWith = 'passphrase';
      markActive();
      render();
      toast('Encrypted journal opened.');
      await runSync('manual');
      return;
    }
    if (!lockEnabled()) {
      const problem = newPassphraseProblem(passphrase, confirmation);
      if (problem) { toast(problem.replace('new passphrases', 'passphrases')); return; }
      // Check the account first: another device may already have set a passphrase.
      if (account.signedIn && navigator.onLine) {
        try {
          await sync();
        } catch (error) {
          if (error.code === 'passphrase') {
            render();
            toast(error.message);
            return;
          }
          // Offline or a passing error: the account's copy is encrypted at the next sync.
        }
      }
      const recoveryCode = await enableEncryption(passphrase);
      unlocked = true;
      markActive();
      render();
      showRecoveryCode(recoveryCode);
      toast('Privacy lock on. Your journal is encrypted on this device.');
      if (account.signedIn) runSync('manual');
      return;
    }
    if (!account.encrypted) {
      if (!await matchesPassphrase(passphrase)) { toast('Incorrect passphrase.'); return; }
      prefs.write('privacyLock', '');
      render();
      toast('Privacy lock turned off.');
      return;
    }
    if (intent === 'change') {
      const problem = newPassphraseProblem(next, confirmation);
      if (problem) { toast(problem); return; }
      await changePassphrase(passphrase, next);
      render();
      toast('Passphrase changed. Your other devices will ask for the new one after they sync.');
      scheduleSync();
    } else if (intent === 'recovery') {
      const recoveryCode = await replaceRecoveryCode(passphrase);
      render();
      showRecoveryCode(recoveryCode);
      toast('New recovery key created. Your other devices get it when they sync.');
      scheduleSync();
    } else if (intent === 'off') {
      if (!confirm('Turn off the privacy lock? Your journal will be stored unencrypted on this device' +
        (account.signedIn ? ' and in your account. Your other devices will also turn off the lock when they sync.' : '.'))) return;
      await disableEncryption(passphrase);
      render();
      toast('Privacy lock turned off. Your journal is no longer encrypted.');
    }
  } catch (error) {
    if (target.id === 'unlock-form' && wrongSecret(error)) {
      failedUnlocks++;
      if (failedUnlocks >= 3) unlockAfter = Date.now() + 15000;
    }
    if (target.id !== 'unlock-form') render();
    report(error.message || 'The privacy lock could not be updated.');
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
});
// The recovery key dialog stays open until the user confirms they saved the key.
const recovery = document.querySelector('#recovery');
const recoveryCode = recovery.querySelector('#recovery-code');
recovery.addEventListener('cancel', event => event.preventDefault());
recovery.addEventListener('close', () => {
  recoveryCode.textContent = '';
  recovery.querySelector('#recovery-copy').textContent = 'Copy';
  recovery.querySelector('#recovery-error').textContent = '';
});
recovery.querySelector('#recovery-copy').addEventListener('click', async event => {
  try {
    await navigator.clipboard.writeText(recoveryCode.textContent);
    event.target.textContent = 'Copied';
  } catch {
    event.target.textContent = 'Select the key to copy it';
  }
});
recovery.querySelector('#recovery-download').addEventListener('click', () => {
  exportFile(['Folio recovery key', '', recoveryCode.textContent, '', 'Created ' + new Date().toLocaleString() + '.',
    'If you forget your Folio passphrase, select "Forgot your passphrase? Use your recovery key" on the lock screen and enter this key.',
    'Anyone with this key and access to your Google account can read your journal. Keep it private.', ''].join('\r\n'),
  'txt', 'text/plain;charset=utf-8', 'folio-recovery-key-' + today());
});
recovery.querySelector('#recovery-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!recovery.querySelector('#recovery-saved').checked) {
    recovery.querySelector('#recovery-error').textContent = 'Save your recovery key, then select the checkbox.';
    return;
  }
  recovery.close();
});
form.elements.type.addEventListener('change', () => fillCategories());
document.querySelector('#editor-close').addEventListener('click', () => editor.close());
document.querySelector('#delete-entry').addEventListener('click', async () => {
  if (!editing || !confirm('Delete this transaction?')) return;
  try {
    await save({ deleted: true }, editing);
    scheduleSync();
    editor.close();
    render();
    toast('Transaction deleted.');
  } catch (error) { toast(error.message); }
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  fields.amount = Math.round(Number(fields.amount) * 100);
  fields.description = fields.description.trim();
  fields.currency = editing?.currency ?? currency();
  if (!fields.description) { toast('Enter a description.'); return; }
  try {
    await save(fields, editing);
    scheduleSync();
    prefs.write('demo', 'no');
    query = typeFilter = categoryFilter = '';
    editor.close();
    render();
    toast('Transaction saved on this device.');
  } catch (error) { toast(error.message || 'Could not save to this device.'); }
});
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); });
window.addEventListener('storage', async event => {
  if (!prefs.owns(event.key)) return;
  // Signed in or out in another tab.
  if (event.key.endsWith(':uid')) {
    location.reload();
    return;
  }
  if (event.key.endsWith(':privacyLock')) {
    unlocked = false;
    if (lockEnabled()) lockApp();
  }
  if (event.key.endsWith(':keyring')) {
    if (!event.oldValue && lockEnabled()) {
      // The lock was turned on in another tab. Ask for the passphrase here too.
      unlocked = false;
      lockApp();
      return;
    }
    if (!event.newValue) {
      // The lock was turned off in another tab: reload the unencrypted journal.
      lock();
      await openJournal();
    }
  }
  applyTheme();
  if (locked()) return;
  // Changes kept in localStorage: by an older version of Folio in another tab, or where IndexedDB fails.
  if (event.key.includes(':operation:')) await loadPending();
  if (event.newValue === null) await restore();
  renderUnlessTyping();
});
// Another tab saved changes, or uploaded them and kept them in this device's history.
watchChanges(async () => {
  if (locked()) return;
  await loadPending();
  await restore();
  renderUnlessTyping();
});
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => {
    if (lockEnabled() && unlocked && Date.now() - lastActivity >= lockDelay) lockApp();
    markActive();
  }, { capture: true });
}
window.addEventListener('online', checkSchedule);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (lockEnabled() && unlocked && Date.now() - lastActivity >= lockDelay) lockApp();
  // Check for changes from other devices when Folio comes back to the screen.
  if (Date.now() - lastPull >= 60 * 1000) lastPull = 0;
  if (followCurrentMonth && month !== today().slice(0, 7)) render();
  checkSchedule();
});
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installEvent = event; if (page() === 'settings') render(); });
setInterval(() => {
  if (lockEnabled() && unlocked && Date.now() - lastActivity >= lockDelay) lockApp();
  if (followCurrentMonth && month !== today().slice(0, 7)) render();
  checkSchedule();
}, 30000);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
applyTheme();
if (account.configured && navigator.onLine) prepareGoogle().catch(() => {});
// Offer a reload when a new version has downloaded, instead of waiting for every window to close.
function watchForUpdates(registration) {
  const offer = worker => {
    if (!worker || !navigator.serviceWorker.controller) return;
    updateWorker = worker;
    renderUnlessTyping();
  };
  offer(registration.waiting);
  registration.addEventListener('updatefound', () => {
    const worker = registration.installing;
    worker?.addEventListener('statechange', () => { if (worker.state === 'installed') offer(worker); });
  });
  let lastCheck = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || Date.now() - lastCheck < 30 * 60 * 1000) return;
    lastCheck = Date.now();
    registration.update().catch(() => {});
  });
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(watchForUpdates).catch(error => console.warn('Offline setup:', error));
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!updateRequested || reloading) return;
    reloading = true;
    location.reload();
  });
}
// After a reload in the same tab, Folio stays open if it was unlocked and in use
// within the last five minutes.
async function resumeSession() {
  const activeAt = Number(sessionPrefs.read('activeAt'));
  if (!lockEnabled() || !activeAt || Date.now() - activeAt >= lockDelay) return;
  if (account.encrypted && !await resumeUnlock()) return;
  unlocked = true;
  lastActivity = activeAt;
}
fingerprintAvailable().then(available => {
  fingerprintSupported = available;
  if (available && page() === 'settings' && !locked()) renderUnlessTyping();
});
// Show the journal kept on this device. If storage is slow, show the page anyway.
// An encrypted journal waits for the passphrase or fingerprint.
const slowStorage = setTimeout(render, 1500);
resumeSession().catch(() => {}).then(() => account.encrypted && !unlocked ? undefined : openJournal()).finally(() => {
  clearTimeout(slowStorage);
  render();
  checkSchedule();
  // Ask for the fingerprint straight away when Folio opens locked.
  if (locked() && account.fingerprint && !document.hidden) fingerprintUnlock({ quiet: true });
});

