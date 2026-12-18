// Keeps an on-device copy of the Google Drive archive in IndexedDB, so synced
// history shows on startup and offline. Each store is a simple key-value map.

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
    async entries() { return [...map].map(([key, value]) => [key, structuredClone(value)]); },
    async write(puts = [], deletes = [], reset = false) {
      if (reset) map.clear();
      for (const key of deletes) map.delete(key);
      for (const [key, value] of puts) map.set(key, structuredClone(value));
    }
  };
}

export function browserStore(name) {
  if (typeof indexedDB === 'undefined') return memoryStore();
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
    async entries() {
      const output = await run('readonly', store => ({ keys: done(store.getAllKeys()), values: done(store.getAll()) }));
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
