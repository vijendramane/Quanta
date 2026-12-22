/** What the SDK keeps on the device for one synced collection. */
export interface SavedState {
  /** `.qdb` image of the collection. */
  bytes: Uint8Array;
  meta: SavedMeta;
}

export interface SavedMeta {
  format: 1;
  collection: string;
  seq: number;
  etag: string | null;
  embedding: import("./types.js").EmbeddingSpec | null;
  syncedAt: number;
  /** Static bundles: display hints from the manifest, so UIs look the same offline. */
  display?: import("./static.js").StaticDisplay;
}

/** Where synced collections are kept between app launches. */
export interface SyncStorage {
  load(key: string): Promise<SavedState | null>;
  save(key: string, state: SavedState): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Keeps data in memory only (lost on reload). */
export class MemoryStorage implements SyncStorage {
  private readonly map = new Map<string, SavedState>();
  async load(key: string): Promise<SavedState | null> {
    return this.map.get(key) ?? null;
  }
  async save(key: string, state: SavedState): Promise<void> {
    this.map.set(key, { bytes: state.bytes.slice(), meta: { ...state.meta } });
  }
  async remove(key: string): Promise<void> {
    this.map.delete(key);
  }
}

/**
 * IndexedDB storage for browsers, PWAs and WebView apps (Capacitor, Ionic, Cordova).
 * Data survives restarts and works offline.
 */
export class IndexedDBStorage implements SyncStorage {
  private db?: Promise<IDBDatabase>;
  constructor(private readonly dbName = "quanta") {}

  static available(): boolean {
    return typeof indexedDB !== "undefined";
  }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      this.db = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("collections");
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB upgrade blocked by another tab"));
      }).catch((e) => {
        this.db = undefined;
        throw e;
      });
    }
    return this.db;
  }

  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction("collections", mode);
      const req = fn(t.objectStore("collections"));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error ?? req.error);
      t.onabort = () => reject(t.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  async load(key: string): Promise<SavedState | null> {
    const v = (await this.tx("readonly", (s) => s.get(key))) as SavedState | undefined;
    if (!v || !(v.bytes instanceof Uint8Array) || v.meta?.format !== 1) return null;
    return v;
  }
  async save(key: string, state: SavedState): Promise<void> {
    await this.tx("readwrite", (s) => s.put(state, key));
  }
  async remove(key: string): Promise<void> {
    await this.tx("readwrite", (s) => s.delete(key));
  }
}

/** IndexedDB in browsers; memory elsewhere (pass `FileStorage` from `quanta-search/node` on servers). */
export function defaultStorage(): SyncStorage {
  return IndexedDBStorage.available() ? new IndexedDBStorage() : new MemoryStorage();
}
