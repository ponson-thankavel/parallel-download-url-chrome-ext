// Settings live in chrome.storage.local. The chosen folder is a FileSystemDirectoryHandle,
// which chrome.storage can't hold, so it is kept in IndexedDB (shared by all extension pages).

export const DEFAULTS = {
  pieces: 6,
  saveMode: 'downloads', // 'downloads' | 'folder'
  subfolder: '',
};

export async function getSettings() {
  return chrome.storage.local.get(DEFAULTS);
}

export async function setSettings(patch) {
  await chrome.storage.local.set(patch);
}

const DB_NAME = 'parallel-downloader';
const STORE = 'kv';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idb(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export const getFolderHandle = () => idb('readonly', (s) => s.get('folder'));
export const setFolderHandle = (handle) => idb('readwrite', (s) => s.put(handle, 'folder'));
