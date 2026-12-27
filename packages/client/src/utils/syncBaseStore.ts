/**
 * The last version both sides of a sync agreed on, one per workspace, for the web version (the desktop app keeps it
 * in its snapshot files). IndexedDB and not localStorage: a second copy of the workspace there could use up the quota
 * and make the workspace itself impossible to save. Any failure means "no base", which the merge handles safely.
 */
const STORE = 'bases';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('apilix-sync', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = work(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export const saveSyncBase = (workspaceId: string, snapshot: unknown) => run('readwrite', (s) => s.put(snapshot, workspaceId));
export const readSyncBase = (workspaceId: string) => run<{ snapshotId?: string } | undefined>('readonly', (s) => s.get(workspaceId));
export const deleteSyncBase = (workspaceId: string) => run('readwrite', (s) => s.delete(workspaceId));
