/**
 * Keeps the page's databases between visits: each one is saved as a SQLite file in IndexedDB,
 * shortly after it changes. Only one tab saves (a Web Lock decides which), because two tabs each
 * hold their own copy and the later save would undo the other's.
 */
import { named, preload } from "./shims/sqlite.js";

/** Where files are kept; IndexedDB in the page, a Map in tests. */
export interface FileStore {
  get(name: string): Promise<Uint8Array | undefined>;
  put(name: string, bytes: Uint8Array): Promise<void>;
  clear(): Promise<void>;
}

const DB = "knobwire";
const FILES = "files";

export async function idbStore(): Promise<FileStore> {
  const db = await new Promise<IDBDatabase>((ok, fail) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(FILES);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  const tx = <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>) =>
    new Promise<T>((ok, fail) => {
      const t = db.transaction(FILES, mode);
      const r = f(t.objectStore(FILES));
      t.oncomplete = () => ok(r.result);
      t.onabort = t.onerror = () => fail(t.error);
    });
  return {
    get: (n) => tx("readonly", (s) => s.get(n) as IDBRequest<Uint8Array | undefined>),
    put: async (n, b) => void (await tx("readwrite", (s) => s.put(b, n))),
    clear: async () => void (await tx("readwrite", (s) => s.clear())),
  };
}

/**
 * True when this tab may save. A reload can start before the old page has let go of the lock, so
 * wait a moment for it. The lock is held until the tab closes.
 */
export function claimSaving(waitMs = 1000): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(false);
  return new Promise((ok) => {
    navigator.locks
      .request("knobwire-data", { signal: AbortSignal.timeout(waitMs) }, () => {
        ok(true);
        return new Promise<void>(() => {});
      })
      .catch(() => ok(false));
  });
}

/** Loads the saved files for the Hub to open. */
export async function load(store: FileStore, names: string[]): Promise<void> {
  for (const n of names) {
    const b = await store.get(n);
    if (b) preload(n, b);
  }
}

/** Moves files the Hub could not open out of the way, so that the page starts, without deleting them. */
export async function setAside(store: FileStore, names: string[]): Promise<void> {
  for (const n of names) {
    const b = await store.get(n);
    if (b) await store.put(`${n}.unreadable`, b);
    preload(n, new Uint8Array());
  }
}

export class Saver {
  private readonly at = new Map<string, number>(); // name -> version saved
  private running: Promise<void> | null = null;
  private nextAt = 0;
  private stopped = false;

  constructor(
    private readonly store: FileStore,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Saves what changed. Without `force`, waits longer between saves the longer they take. */
  async save(force = false): Promise<void> {
    if (this.running) await this.running.catch(() => {});
    if (this.stopped || (!force && this.now() < this.nextAt)) return;
    this.running = this.write().finally(() => (this.running = null));
    return this.running;
  }

  private async write(): Promise<void> {
    const t0 = this.now();
    try {
      for (const [name, db] of named()) {
        const v = db.version;
        if (this.at.get(name) === v) continue;
        const bytes = db.export();
        if (!bytes) continue; // in a transaction: next time
        await this.store.put(name, bytes);
        this.at.set(name, v);
      }
    } finally {
      // at most about 5% of the time goes to saving
      this.nextAt = this.now() + Math.min(60_000, 20 * (this.now() - t0));
    }
  }

  /** Deletes everything and saves nothing more. */
  async clear(): Promise<void> {
    this.stopped = true;
    await this.running?.catch(() => {});
    await this.store.clear();
  }
}
