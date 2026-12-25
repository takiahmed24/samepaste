// Everything this device keeps: the key, the items, the files, and what still has to be sent.
let opening;
function db() {
  opening ??= new Promise((resolve, reject) => {
    const r = indexedDB.open('samepaste', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('info');
      r.result.createObjectStore('items', { keyPath: 'id' });
      r.result.createObjectStore('files');
      r.result.createObjectStore('drops');
    };
    r.onsuccess = () => {
      // iOS may close the database while the app sleeps. Open it again on the next call.
      r.result.onclose = () => { opening = null; };
      r.result.onversionchange = () => { r.result.close(); opening = null; };
      resolve(r.result);
    };
    r.onerror = () => { opening = null; reject(r.error); };
  });
  return opening;
}

/** Runs `work` in one transaction: all of it is kept, or nothing. `work` must not wait for anything. */
export async function write(work, again = true) {
  let tx;
  try { tx = (await db()).transaction(['info', 'items', 'files', 'drops'], 'readwrite'); } catch (e) {
    if (!again || e.name !== 'InvalidStateError') throw e;
    opening = null;
    return write(work, false);
  }
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Not saved'));
  });
  work((name) => tx.objectStore(name));
  return done;
}

async function read(store, call, again = true) {
  let tx;
  try { tx = (await db()).transaction(store, 'readonly'); } catch (e) {
    if (!again || e.name !== 'InvalidStateError') throw e;
    opening = null;
    return read(store, call, false);
  }
  return new Promise((resolve, reject) => {
    const r = call(tx.objectStore(store));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export const getInfo = (k) => read('info', (s) => s.get(k));
export const allItems = () => read('items', (s) => s.getAll());
export const getFile = (id) => read('files', (s) => s.get(id));
export const fileIds = () => read('files', (s) => s.getAllKeys());
export const allDrops = () => read('drops', (s) => s.getAllKeys());
