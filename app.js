import { categoryNames, csv, currencies, dateKey, drive, latest, pending, prefs, prepareGoogle, save, sync } from './ledger.js';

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
let typeFilter = '';
let categoryFilter = '';
let query = '';
let editing;
let toastTimer;
let installEvent;
let cloudError = '';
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
  return '<header class="top"><div><h1>' + names[current] + '</h1><p>' + subtitles[current] + '</p></div><div class="actions">' +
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
    (drive.loaded ? 'History loaded' : email ? 'Linked' : 'Setup required') + '</span></div><p>' + (email ? 'Account ' + esc(email) + '<br>' : '') +
    count + ' pending ' + (count === 1 ? 'change' : 'changes') + ' on this device.' + (last ? '<br>Last upload ' + new Date(last).toLocaleString() + '.' : '') +
    '</p><p>Weekly sync runs while Folio is open, online and authorized. Open Drive history after reopening Folio to access archived entries.</p>' +
    '<form id="drive-config"><label>Google OAuth web client ID<input name="client" maxlength="300" placeholder="…apps.googleusercontent.com" value="' +
    esc(client) + '"' + (prefs.read('owner') ? ' readonly' : '') + '></label>' + (prefs.read('owner') ? '' : '<button class="button">Save Drive setup</button>') +
    '</form><div class="actions"><button class="button primary" data-action="sync"' + disabled + '>' + (drive.busy ? 'Working…' : 'Sync now') +
    '</button><button class="button" data-action="history"' + disabled + '>Open Drive history</button></div>' +
    (cloudError ? '<p role="status" class="negative">' + esc(cloudError) + '</p>' : '') +
    '</section><section class="card"><div class="section-head"><h2>Preferences &amp; export</h2></div><label>Display and entry currency<select id="currency">' +
    options(currencies, currency()) + '</select></label><p>Each transaction keeps its original currency. The dashboard shows one currency at a time.</p><div class="actions">' +
    '<button class="button" data-action="csv-all">↓ Export all CSV</button><button class="button" data-action="json">↓ Export JSON</button></div>' +
    '<p>Exports use your available journal. Load Drive history first when you need archived entries.</p><div class="actions"><button class="button" data-action="demo">' +
    (isDemo() ? 'Exit sample mode' : 'Explore sample data') + '</button>' + (installEvent ? '<button class="button" data-action="install">Install app</button>' : '') +
    '</div><p>To install manually, use Add to Home Screen or Install in your mobile browser menu.</p></section></div>';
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
  const current = page();
  document.querySelectorAll('nav [data-page]').forEach(link => {
    if (link.dataset.page === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.querySelector('#side-status').textContent = drive.loaded ? 'History loaded' : prefs.read('owner') ? 'History on Drive' : 'Local journal ready';
  const rows = rowsForView();
  const period = periodRows(rows);
  const notice = isDemo() ? '<div class="notice"><span><strong>Sample data</strong> · Explore with example transactions</span><button data-action="demo">Exit sample mode</button></div>' :
    prefs.read('owner') && !drive.loaded && current !== 'settings' ? '<div class="notice"><span>Archived transactions are on Google Drive.</span><button data-action="history">Open Drive history</button></div>' :
    !isDemo() && prefs.read('client') && drive.due && pending().length && current !== 'settings' ? '<div class="notice"><span>Your weekly Drive sync is due.</span><button data-action="sync">Sync now</button></div>' : '';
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
async function runSync(mode) {
  if (drive.busy || (mode === 'auto' && (!drive.authorized || !drive.due || !pending().length || document.hidden))) return;
  if (!navigator.onLine) {
    if (mode !== 'auto') toast('Connect to the internet to access Google Drive.');
    return;
  }
  cloudError = '';
  const result = sync(mode);
  if (mode !== 'auto') {
    prefs.write('demo', 'no');
    render();
  }
  try {
    const message = await result;
    if (message || mode === 'history') toast(message ?? 'Drive history loaded.');
  } catch (error) {
    cloudError = error.message;
    toast(cloudError);
  } finally {
    render();
  }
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
    case 'csv-filtered':
    case 'csv-all':
    case 'json': {
      if (prefs.read('owner') && !drive.loaded && !isDemo() && !confirm('Drive history has not been loaded. Export the entries currently available?')) return;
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
  if (id === 'period') month = value;
  else if (id === 'type-filter') { typeFilter = value; renderResults(); return; }
  else if (id === 'category-filter') { categoryFilter = value; renderResults(); return; }
  else if (id === 'currency') prefs.write('currency', value);
  else return;
  render();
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
    prefs.write('demo', 'no');
    month = fields.date.slice(0, 7);
    query = typeFilter = categoryFilter = '';
    editor.close();
    render();
    toast('Transaction saved on this device.');
  } catch (error) { toast(error.message || 'Could not save to this device.'); }
});
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); if (page() === 'settings' && prefs.read('client')) prepareGoogle(); });
window.addEventListener('storage', event => { if (prefs.owns(event.key)) render(); });
window.addEventListener('online', () => runSync('auto'));
document.addEventListener('visibilitychange', () => runSync('auto'));
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installEvent = event; if (page() === 'settings') render(); });
setInterval(() => runSync('auto'), 60000);
if (prefs.read('client') && navigator.onLine) prepareGoogle();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(error => console.warn('Offline setup:', error));
render();

