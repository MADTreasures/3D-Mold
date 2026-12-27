// Remembers the last opened model on the device (IndexedDB), so it can be picked up again
// after the app was closed or Android cleared it from memory.
const DB = 'mold3d', STORE = 'kv', KEY = 'last-model';
const LIMIT = 150 * 1024 * 1024;

function open() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no indexedDB')); return; }
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function tx(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(req && req.result); };
    t.onabort = t.onerror = () => { db.close(); reject(t.error); };
  }));
}

/** Stores the model file; failures (private mode, full storage) are not an error for the app. */
export async function rememberModel(name, blob) {
  try {
    if (blob.size > LIMIT) { await tx('readwrite', (s) => s.delete(KEY)); return false; }
    await tx('readwrite', (s) => s.put({ name, blob, size: blob.size, time: Date.now() }, KEY));
    return true;
  } catch (e) { return false; }
}
/** {name, blob, size, time} or null. */
export async function lastModel() {
  try {
    const v = await tx('readonly', (s) => s.get(KEY));
    return v && v.blob && v.name ? v : null;
  } catch (e) { return null; }
}
export async function forgetModel() {
  try { await tx('readwrite', (s) => s.delete(KEY)); } catch (e) { /* ignore */ }
}
