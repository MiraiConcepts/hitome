// Web backend for snapshot-cache: one IndexedDB store keyed by snapshot key.
// Values must stay JSON-serializable
// so both platforms round-trip identically. Best-effort: failures cost
// freshness only.
import { openDB, type IDBPDatabase } from 'idb';

const DB_NAME = 'hitome-snapshots';
const STORE = 'snapshots';

let dbPromise: Promise<IDBPDatabase> | null = null;
const db = () =>
  (dbPromise ??= openDB(DB_NAME, 1, {
    upgrade(d) {
      d.createObjectStore(STORE);
    },
  }));

/** Read a snapshot; null when missing or unreadable. */
export async function readSnapshot<T>(key: string): Promise<T | null> {
  try {
    return ((await (await db()).get(STORE, key)) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Fire-and-forget write; the next successful write overwrites. */
export function writeSnapshot(key: string, value: unknown): void {
  db()
    .then((d) => d.put(STORE, value, key))
    .catch(() => {
      // Not worth surfacing — the cache only ever costs freshness.
    });
}

/**
 * Drop every snapshot — see the native twin for why a server change must.
 * `keepPrefs` spares the Settings choices (keys starting `prefs-`), for a
 * log out and back in: see the native twin.
 */
export async function clearSnapshots(keepPrefs = false): Promise<void> {
  try {
    const d = await db();
    if (!keepPrefs) {
      await d.clear(STORE);
      return;
    }
    const tx = d.transaction(STORE, 'readwrite');
    for (const key of await tx.store.getAllKeys())
      if (!String(key).startsWith('prefs-')) void tx.store.delete(key);
    await tx.done;
  } catch {
    // Same best-effort contract as the rest of this module.
  }
}
