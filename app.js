import { categoryNames, csv, currencies, dateKey, drive, keepStorage, latest, pending, prefs, prepareGoogle, restore, save, sync } from './ledger.js';

const main = document.querySelector('main');
const editor = document.querySelector('#editor');
const form = document.querySelector('#entry-form');
const toastBox = document.querySelector('#toast');
const palette = ['#7255df', '#a589f2', '#f3a882', '#53bca1', '#6785df', '#dd76a0', '#d4a14c', '#8781a0'];
const symbols = ['◇', '▣', '⌂', '↗', '☆', '+', '✦', '•'];
const names = { overview: 'Overview', transactions: 'Transactions', categories: 'Categories', settings: 'Settings' };
const subtitles = { overview: 'A clear view of where your money goes.', transactions: 'Find, review and update your entries.', categories: 'Explore what you spend, category by category.', settings: 'Manage your currency, exports and Drive archive.' };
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
// Upload changes this long after the last edit, so a burst of edits makes one Drive file.
const syncDelay = 8000;
const retryDelay = 5 * 60 * 1000;
let syncTimer;
let autoSyncAfter = 0;
let updateWorker;
let updateRequested = false;
const lockDelay = 5 * 60 * 1000;
let unlocked = false;
let lastActivity = Date.now();
let unlockAfter = 0;
let failedUnlocks = 0;
const lockEnabled = () => Boolean(prefs.read('privacyLock'));
const locked = () => lockEnabled() && !unlocked;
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
function lockApp() {
  if (!lockEnabled()) return;
  unlocked = false;
  if (editor.open) editor.close();
  form.reset();
  editing = undefined;
  toast('');
  render();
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
const allReal = () => latest([...drive.archive, ...pending()]).filter(row => !row.deleted);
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
  const last = Number(prefs.read('lastSync', 0));
  const client = prefs.read('client');
  const email = prefs.read('email');
  const count = latest(pending()).length;
  const disabled = drive.busy || !client ? ' disabled' : '';
  return '<div class="settings"><section class="card"><div class="section-head"><h2>Google Drive</h2><span class="badge">' +
    (drive.authorized ? 'Connected' : drive.saved ? 'History on device' : email ? 'Linked' : 'Setup required') + '</span></div><p>' + (email ? 'Account ' + esc(email) + '<br>' : '') +
    count + ' pending ' + (count === 1 ? 'change' : 'changes') + ' on this device.' + (last ? '<br>Last upload ' + new Date(last).toLocaleString() + '.' : '') +
    '</p><p>While Folio is open, online and connected to Google, it uploads changes a few seconds after you save them. Google connections last about an hour. After that, select Sync now to reconnect. ' +
    'Synced history is also kept on this device, so it shows when you reopen Folio or go offline.</p>' +
    '<form id="drive-config"><label>Google OAuth web client ID<input name="client" maxlength="300" placeholder="…apps.googleusercontent.com" value="' +
    esc(client) + '"' + (prefs.read('owner') ? ' readonly' : '') + '></label>' + (prefs.read('owner') ? '' : '<button class="button">Save Drive setup</button>') +
    '</form><div class="actions"><button class="button primary" data-action="sync"' + disabled + '>' + (drive.busy ? 'Working…' : 'Sync now') +
    '</button><button class="button" data-action="history"' + disabled + '>Refresh from Drive</button></div>' +
    (cloudError ? '<p role="status" class="negative">' + esc(cloudError) + '</p>' : '') +
    '<p><a class="plain" href="./privacy.html">Privacy policy</a> · What Folio stores and how to delete it.</p>' +
    '</section><section class="card"><div class="section-head"><h2>Preferences &amp; export</h2></div><label>Display and entry currency<select id="currency">' +
    options(currencies, currency()) + '</select></label><p>Each transaction keeps its original currency. The dashboard shows one currency at a time.</p>' +
    '<label>Theme<select id="theme">' + options(themes, prefs.read('theme', 'System')) + '</select></label><div class="actions">' +
    '<button class="button" data-action="csv-all">↓ Export all CSV</button><button class="button" data-action="json">↓ Export JSON</button></div>' +
    '<p>Exports include the history kept on this device. On a new device, select Refresh from Drive first.</p><div class="actions"><button class="button" data-action="demo">' +
    (isDemo() ? 'Exit sample mode' : 'Explore sample data') + '</button>' + (installEvent ? '<button class="button" data-action="install">Install app</button>' : '') +
    '</div><p>To install manually, use Add to Home Screen or Install in your mobile browser menu.</p></section>' +
    '<section class="card"><div class="section-head"><h2>Privacy lock</h2><span class="badge">' + (lockEnabled() ? 'On' : 'Off') + '</span></div>' +
    '<p>Hide your journal on startup or after five minutes without activity. The lock applies to this browser or installed app. Stored entries remain readable through browser storage tools.</p>' +
    '<form id="lock-settings"><label>' + (lockEnabled() ? 'Current passphrase' : 'Create a passphrase') +
    '<input name="passphrase" type="password" required maxlength="128" minlength="8" autocomplete="' + (lockEnabled() ? 'current-password' : 'new-password') + '"></label>' +
    (lockEnabled() ? '' : '<label>Confirm passphrase<input name="confirm" type="password" required maxlength="128" minlength="8" autocomplete="new-password"></label>') +
    '<div class="actions"><button class="button">' + (lockEnabled() ? 'Turn off lock' : 'Enable privacy lock') + '</button>' +
    (lockEnabled() ? '<button type="button" class="button primary" data-action="lock">Lock now</button>' : '') + '</div></form></section></div>';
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
    if (main.querySelector('#unlock-form')) return;
    main.innerHTML = '<section class="card lock-card"><h1>Folio is locked</h1><p>Enter your passphrase to open your journal.</p>' +
      '<form id="unlock-form"><label>Passphrase<input name="passphrase" type="password" required maxlength="128" autocomplete="current-password"></label>' +
      '<p id="unlock-error" role="status"></p><button class="button primary">Unlock Folio</button></form></section>';
    return;
  }
  if (followCurrentMonth) month = today().slice(0, 7);
  const current = page();
  document.querySelectorAll('nav [data-page]').forEach(link => {
    if (link.dataset.page === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.querySelector('#side-status').textContent = drive.authorized ? 'Connected' : drive.saved ? 'History on this device' : prefs.read('owner') ? 'History on Drive' : 'Local journal ready';
  const rows = rowsForView();
  const period = periodRows(rows);
  const notice = updateWorker ? '<div class="notice"><span>A new version of Folio is ready.</span><button data-action="update">Reload</button></div>' :
    isDemo() ? '<div class="notice"><span><strong>Sample data</strong> · Explore with example transactions</span><button data-action="demo">Exit sample mode</button></div>' :
    prefs.read('owner') && !drive.available && current !== 'settings' ? '<div class="notice"><span>Your synced transactions are on Google Drive.</span><button data-action="history">Load Drive history</button></div>' :
    prefs.read('client') && drive.due && current !== 'settings' ? '<div class="notice"><span>Some changes are saved only on this device.</span><button data-action="sync">Sync now</button></div>' : '';
  main.innerHTML = top(current, rows) + notice + ({ overview: () => overview(rows, period), transactions: () => transactions(period),
    categories: () => categoryPage(period), settings })[current]();
  renderResults(period);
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
function exportFile(content, extension, mime) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'folio-' + today() + '.' + extension;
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
  if (locked() || drive.busy) return false;
  if (mode === 'auto' && (!drive.authorized || !pending().length || document.hidden ||
    Date.now() < autoSyncAfter || Date.now() - lastEdit < syncDelay)) return false;
  if (!navigator.onLine) {
    if (mode !== 'auto') toast('Connect to the internet to access Google Drive.');
    return false;
  }
  cloudError = '';
  const result = sync(mode);
  if (mode !== 'auto') {
    prefs.write('demo', 'no');
    render();
  }
  try {
    const message = await result;
    autoSyncAfter = 0;
    if (message || mode === 'history') toast(message ?? 'Drive history loaded.');
    return mode === 'history' ? drive.loaded : Boolean(message);
  } catch (error) {
    cloudError = error.message;
    // Retry background uploads after a pause instead of every half minute.
    if (mode === 'auto') autoSyncAfter = Date.now() + retryDelay;
    toast(cloudError);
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
// Upload soon after an edit while Google access is still valid.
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
    case 'history': await runSync('history'); break;
    case 'sync': await runSync('manual'); break;
    case 'update':
      updateRequested = true;
      if (updateWorker?.state === 'activated') location.reload();
      else updateWorker?.postMessage('skip-waiting');
      break;
    case 'lock': lockApp(); break;
    case 'csv-filtered':
    case 'csv-all':
    case 'json': {
      if (prefs.read('owner') && !drive.available && !isDemo() && !confirm('Drive history has not been loaded. Export the entries currently available?')) return;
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
main.addEventListener('change', event => {
  const { id, value } = event.target;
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
  if (!['unlock-form', 'lock-settings'].includes(target.id)) return;
  event.preventDefault();
  const { passphrase, confirm: confirmation } = Object.fromEntries(new FormData(target));
  const button = target.querySelector('button');
  button.disabled = true;
  try {
    if (target.id === 'unlock-form') {
      const error = target.querySelector('#unlock-error');
      if (Date.now() < unlockAfter) { error.textContent = 'Wait a few seconds and try again.'; return; }
      if (!await matchesPassphrase(passphrase)) {
        failedUnlocks++;
        if (failedUnlocks >= 3) unlockAfter = Date.now() + 15000;
        error.textContent = 'Incorrect passphrase.';
        return;
      }
      failedUnlocks = 0;
      unlockAfter = 0;
      unlocked = true;
      lastActivity = Date.now();
      render();
      return;
    }
    if (lockEnabled()) {
      if (!await matchesPassphrase(passphrase)) { toast('Incorrect passphrase.'); return; }
      prefs.write('privacyLock', '');
      toast('Privacy lock turned off.');
    } else {
      if (passphrase !== confirmation) { toast('The passphrases must match.'); return; }
      const salt = crypto.randomUUID();
      prefs.write('privacyLock', salt + '.' + await passphraseHash(passphrase, salt));
      unlocked = true;
      lastActivity = Date.now();
      toast('Privacy lock enabled.');
    }
    render();
  } catch {
    toast('The privacy lock could not be updated.');
  } finally {
    button.disabled = false;
  }
});
main.addEventListener('submit', event => {
  if (event.target.id !== 'drive-config') return;
  event.preventDefault();
  if (prefs.read('owner')) return;
  const client = event.target.elements.client.value.trim();
  if (client && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(client)) {
    toast('Enter a Google OAuth web client ID ending in apps.googleusercontent.com.');
    return;
  }
  prefs.write('client', client);
  if (client) prepareGoogle();
  render();
  toast(client ? 'Drive setup saved.' : 'Drive setup cleared.');
});
form.elements.type.addEventListener('change', () => fillCategories());
document.querySelector('#editor-close').addEventListener('click', () => editor.close());
document.querySelector('#delete-entry').addEventListener('click', () => {
  if (!editing || !confirm('Delete this transaction?')) return;
  try {
    save({ deleted: true }, editing);
    scheduleSync();
    editor.close();
    render();
    toast('Transaction deleted.');
  } catch (error) { toast(error.message); }
});
form.addEventListener('submit', event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  fields.amount = Math.round(Number(fields.amount) * 100);
  fields.description = fields.description.trim();
  fields.currency = editing?.currency ?? currency();
  if (!fields.description) { toast('Enter a description.'); return; }
  try {
    save(fields, editing);
    scheduleSync();
    prefs.write('demo', 'no');
    query = typeFilter = categoryFilter = '';
    editor.close();
    render();
    toast('Transaction saved on this device.');
  } catch (error) { toast(error.message || 'Could not save to this device.'); }
});
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); if (page() === 'settings' && prefs.read('client')) prepareGoogle(); });
window.addEventListener('storage', async event => {
  if (!prefs.owns(event.key)) return;
  if (event.key.endsWith(':privacyLock')) {
    unlocked = false;
    if (lockEnabled()) lockApp();
  }
  applyTheme();
  // Another tab may have uploaded changes and kept them in this device's history.
  if (event.newValue === null) await restore();
  render();
});
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => {
    if (lockEnabled() && unlocked && Date.now() - lastActivity >= lockDelay) lockApp();
    lastActivity = Date.now();
  }, { capture: true });
}
window.addEventListener('online', checkSchedule);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (lockEnabled() && unlocked && Date.now() - lastActivity >= lockDelay) lockApp();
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
if (prefs.read('client') && navigator.onLine) prepareGoogle();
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
// Show the history kept on this device. If storage is slow, show the page anyway.
const slowStorage = setTimeout(render, 1500);
restore().finally(() => { clearTimeout(slowStorage); render(); });

