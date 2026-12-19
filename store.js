// Keeps Folio's journal on the device in IndexedDB: the copy of the account's
// entries and the changes not yet synced. Each store is a simple key-value map.

function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// In-memory store: used by tests and when IndexedDB is unavailable.
export function memoryStore() {
  const map = new Map();
  return {
    // All entries, or only those whose key starts with prefix.
    async entries(prefix = '') { return [...map].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)]); },
    async write(puts = [], deletes = [], reset = false) {
      if (reset) map.clear();
      for (const key of deletes) map.delete(key);
      for (const [key, value] of puts) map.set(key, structuredClone(value));
    }
  };
}

export function browserStore(name) {
  // fallback: nothing written here survives a restart.
  if (typeof indexedDB === 'undefined') return { ...memoryStore(), fallback: true };
  let opening;
  const open = () => opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('kv');
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = undefined; };
      resolve(db);
    };
    request.onerror = () => { opening = undefined; reject(request.error); };
  });
  async function run(mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('kv', mode);
      const output = work(transaction.objectStore('kv'));
      transaction.oncomplete = () => resolve(output);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Device storage was interrupted.'));
    });
  }
  return {
    async entries(prefix = '') {
      const range = prefix ? IDBKeyRange.bound(prefix, prefix + '\uffff') : undefined;
      const output = await run('readonly', store => ({ keys: done(store.getAllKeys(range)), values: done(store.getAll(range)) }));
      const [keys, values] = await Promise.all([output.keys, output.values]);
      return keys.map((key, index) => [key, values[index]]);
    },
    // Applies all changes in one transaction: either all are stored or none.
    write(puts = [], deletes = [], reset = false) {
      return run('readwrite', store => {
        if (reset) store.clear();
        for (const key of deletes) store.delete(key);
        for (const [key, value] of puts) store.put(value, key);
      });
    }
  };
}
