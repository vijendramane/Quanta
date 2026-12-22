import { QuantaError, invalid } from "./errors.js";
import { Http, isBrowser } from "./http.js";
import { StaticSource, type StaticDisplay } from "./static.js";
import { defaultStorage, type SavedMeta, type SyncStorage } from "./storage.js";
import type { EmbeddingSpec, Hit, Metric, SearchOptions, SearchResult, StoredRecord, Vector } from "./types.js";
import { decodeVector, fnv1a, toF32 } from "./vector.js";
import { WasmQuanta, embedText, loadEngine, type WasmSource } from "./wasm.js";

export interface SyncOptions {
  /** Where the local copy lives. Default: IndexedDB in browsers, memory elsewhere. */
  storage?: SyncStorage;
  /**
   * Refresh in the background every `intervalMs` milliseconds (default 60000),
   * when the device comes back online and when the app returns to the foreground.
   * `0` disables automatic refresh; call `sync()` yourself.
   */
  intervalMs?: number;
  /** Changes per request while catching up (server maximum applies). */
  pageSize?: number;
  /**
   * Turn query text into a vector yourself (e.g. an on-device model). By default
   * built-in-hash collections embed on the device and others ask the server.
   */
  embed?: (text: string) => Promise<Vector> | Vector;
  /** Cache this many query embeddings fetched from the server (default 256). */
  embedCacheSize?: number;
  /** Custom location of `quanta_wasm_bg.wasm`. */
  wasm?: WasmSource;
}

export interface SyncReport {
  /** `snapshot`: full download. `changes`: incremental. `unchanged`: already current. */
  kind: "snapshot" | "changes" | "unchanged";
  upserted: number;
  deleted: number;
  seq: number;
  tookMs: number;
}

type Events = {
  /** After every successful sync that changed local data. */
  change: SyncReport;
  /** After every sync attempt that succeeded. */
  sync: SyncReport;
  /** A background sync failed (the local copy keeps working). */
  error: QuantaError;
};

interface ChangePage {
  reset: boolean;
  since: number;
  next: number;
  latest: number;
  has_more: boolean;
  upserts: { id: string; vector: string; metadata?: Record<string, unknown> | null }[];
  deletes: string[];
}

/**
 * A collection copied to this device. Searches run locally (no network, ~1 ms);
 * `sync()` downloads only what changed since last time.
 */
/** Numbers compared per query (records x dimension) up to which search is exhaustive by default. */
const EXACT_LIMIT = 20_000 * 512;

export class SyncedCollection {
  private db!: WasmQuanta;
  private meta!: SavedMeta;
  private inflight?: Promise<SyncReport>;
  private timer?: ReturnType<typeof setInterval>;
  private readonly listeners: { [K in keyof Events]: Set<(e: Events[K]) => void> } = {
    change: new Set(),
    sync: new Set(),
    error: new Set(),
  };
  private readonly embedCache = new Map<string, Float32Array>();
  private readonly cleanups: (() => void)[] = [];
  private closed = false;

  private constructor(
    private readonly remote: Http | StaticSource,
    readonly name: string,
    private readonly storage: SyncStorage,
    private readonly key: string,
    private readonly options: SyncOptions,
  ) {}

  /** @internal use `quanta.sync(name)` */
  static async open(remote: Http | StaticSource, name: string, options: SyncOptions): Promise<SyncedCollection> {
    if (!name) throw invalid("collection name is required");
    await loadEngine(options.wasm);
    const storage = options.storage ?? defaultStorage();
    // Namespaced by server and key (or bundle URL) so two projects never share a local copy.
    const key =
      remote instanceof StaticSource
        ? `static-${fnv1a(remote.manifestUrl)}-${name}`
        : `${fnv1a(remote.baseUrl)}-${fnv1a(remote.apiKey)}-${name}`;
    const c = new SyncedCollection(remote, name, storage, key, options);
    let saved = null;
    try {
      saved = await storage.load(key);
    } catch {
      // unreadable local copy: start over from the server
    }
    if (saved) {
      try {
        c.db = WasmQuanta.fromBytes(saved.bytes);
        c.meta = saved.meta;
      } catch {
        saved = null;
      }
    }
    if (!saved) {
      await c.sync(); // first run: we need data before searching
    } else {
      c.sync().catch(() => {}); // offline-first: refresh quietly, errors go to "error" listeners
    }
    c.startAuto();
    return c;
  }

  /** Records on the device. */
  get size(): number {
    return this.db.size;
  }
  /** Vector dimension. */
  get dimension(): number {
    return this.db.dim;
  }
  /** Static bundles: which metadata fields a UI should show (title, body, ...), saved for offline use. */
  get display(): StaticDisplay | null {
    return this.meta.display ?? null;
  }
  /** True when this collection comes from a static bundle (no server). */
  get isStatic(): boolean {
    return this.remote instanceof StaticSource;
  }
  /** Version of the static bundle on the device, or the server's ETag. */
  get version(): string | null {
    return this.meta.etag;
  }
  /** Server sequence number the local copy is current to. */
  get seq(): number {
    return this.meta.seq;
  }
  /** When the last successful sync finished (ms since epoch). */
  get lastSyncedAt(): Date {
    return new Date(this.meta.syncedAt);
  }
  /** The collection's embedding model, or `null` for bring-your-own-vector collections. */
  get embedding(): EmbeddingSpec | null {
    return this.meta.embedding;
  }
  /** True when text queries work with no network. */
  get offlineText(): boolean {
    return !!this.options.embed || !!this.meta.embedding?.on_device;
  }

  on<K extends keyof Events>(event: K, fn: (e: Events[K]) => void): () => void {
    this.listeners[event].add(fn);
    return () => this.listeners[event].delete(fn);
  }

  private emit<K extends keyof Events>(event: K, e: Events[K]): void {
    for (const fn of this.listeners[event]) {
      try {
        fn(e);
      } catch {
        // a listener's bug must not break syncing
      }
    }
  }

  /** Search the local copy. Works offline (text needs an on-device embedder; see `offlineText`). */
  async search(options: SearchOptions): Promise<SearchResult> {
    const started = now();
    const k = options.k ?? 10;
    if (!Number.isInteger(k) || k < 1) throw invalid("k must be a positive integer");
    let query: Float32Array;
    if (options.vector !== undefined) {
      query = toF32(options.vector, this.dimension);
    } else if (typeof options.text === "string") {
      query = await this.embedQuery(options.text);
    } else {
      throw invalid("search needs `text` or `vector`");
    }
    const metric = this.metric();
    let results: Hit[] = [];
    if (!(metric === "cosine" && query.every((x) => x === 0))) {
      const opts: Record<string, unknown> = { includeMetadata: options.includeMetadata ?? true };
      if (options.filter !== undefined) opts.filter = options.filter;
      if (options.ef !== undefined) opts.ef = options.ef;
      if (options.exact !== undefined) opts.exact = options.exact;
      else if (options.ef === undefined) {
        // Up to about 20,000 records, comparing every one takes a few milliseconds and never
        // misses a match. Above that, walk the index, widely for the built-in embedder: its
        // sparse vectors have few close neighbours, which makes the graph harder to follow.
        if (this.size * this.dimension <= EXACT_LIMIT) opts.exact = true;
        else if (this.meta.embedding?.kind === "hash") opts.ef = 400;
      }
      let raw: { id: string; distance: number; metadata?: Record<string, unknown> | null }[];
      try {
        raw = this.db.search(query, k, opts);
      } catch (e) {
        throw invalid(e instanceof Error ? e.message : String(e));
      }
      results = raw.map((h) => {
        const hit: Hit = { id: h.id, distance: h.distance };
        if (metric === "cosine") hit.score = 1 - h.distance;
        else if (metric === "dot") hit.score = -h.distance;
        if (options.includeMetadata !== false) hit.metadata = h.metadata ?? null;
        return hit;
      });
    }
    return { results, tookMs: round2(now() - started), source: "local" };
  }

  /** A record from the local copy, or `null`. */
  get(id: string, options: { includeVector?: boolean } = {}): StoredRecord | null {
    const r = this.db.get(id) as { id: string; vector: number[] | Float32Array; metadata?: Record<string, unknown> | null } | undefined;
    if (!r) return null;
    const out: StoredRecord = { id: r.id, metadata: r.metadata ?? null };
    if (options.includeVector) out.vector = Array.from(r.vector);
    return out;
  }

  /** Ids of every record on the device. */
  ids(): string[] {
    return this.db.ids();
  }

  /**
   * Bring the local copy up to date. Concurrent calls share one request.
   * Throws when offline; the local copy stays usable.
   */
  sync(): Promise<SyncReport> {
    if (this.closed) return Promise.reject(new QuantaError("closed", "this collection was closed"));
    this.inflight ??= this.runSync().then(
      (r) => {
        this.inflight = undefined;
        this.emit("sync", r);
        if (r.kind !== "unchanged") this.emit("change", r);
        return r;
      },
      (e: unknown) => {
        this.inflight = undefined;
        const err = e instanceof QuantaError ? e : new QuantaError("sync_failed", String(e));
        this.emit("error", err);
        throw err;
      },
    );
    return this.inflight;
  }

  /** Stop background syncing. The saved copy stays on the device. */
  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const c of this.cleanups.splice(0)) c();
  }

  /** Stop syncing and delete the local copy from the device. */
  async clear(): Promise<void> {
    this.close();
    await this.storage.remove(this.key);
  }

  // ----- internals -----

  private metric(): Metric {
    return (this.db.config() as { metric: Metric }).metric;
  }

  private async embedQuery(text: string): Promise<Float32Array> {
    if (this.options.embed) return toF32(await this.options.embed(text), this.dimension);
    const spec = this.meta.embedding;
    if (!spec) throw invalid(`collection "${this.name}" has no embedding model; search with \`vector\``);
    if (spec.on_device) return embedText((spec.query_prefix ?? "") + text, this.dimension);
    if (!(this.remote instanceof Http)) {
      throw invalid(
        `collection "${this.name}" uses ${spec.model}, which cannot run on the device; pass \`embed\` to sync() or search by \`vector\``,
      );
    }
    const http = this.remote;
    const hit = this.embedCache.get(text);
    if (hit) return hit;
    let vecs: number[][];
    try {
      const r = await http.json<{ embeddings: number[][] }>(
        "POST",
        `/v1/collections/${encodeURIComponent(this.name)}/embed`,
        { body: { texts: [text], purpose: "query" }, idempotent: true },
      );
      vecs = r.embeddings;
    } catch (e) {
      if (e instanceof QuantaError && e.status === 0) {
        throw new QuantaError(
          "offline",
          `text search on "${this.name}" needs the server to embed the query (model ${spec.model}) and the device is offline; ` +
            "pass `embed` to use an on-device model, or search by `vector`",
        );
      }
      throw e;
    }
    const v = toF32(vecs[0] ?? [], this.dimension);
    this.embedCache.set(text, v);
    const max = this.options.embedCacheSize ?? 256;
    while (this.embedCache.size > max) this.embedCache.delete(this.embedCache.keys().next().value as string);
    return v;
  }

  private async runSync(): Promise<SyncReport> {
    const started = now();
    if (this.remote instanceof StaticSource) return this.syncStatic(this.remote, started);
    const http = this.remote;
    if (!this.db) return this.downloadSnapshot(http, started);
    let upserted = 0;
    let deleted = 0;
    let since = this.meta.seq;
    const limit = this.options.pageSize;
    for (;;) {
      const page = await http.json<ChangePage>(
        "GET",
        `/v1/collections/${encodeURIComponent(this.name)}/changes`,
        { query: { since, limit } },
      );
      if (page.reset) return this.downloadSnapshot(http, started);
      for (const u of page.upserts) {
        this.db.upsert(u.id, decodeVector(u.vector), u.metadata ?? undefined);
        upserted++;
      }
      for (const id of page.deletes) {
        if (this.db.delete(id)) deleted++;
      }
      since = page.next;
      if (!page.has_more) break;
    }
    const changed = upserted > 0 || deleted > 0 || since !== this.meta.seq;
    this.meta = { ...this.meta, seq: since, syncedAt: Date.now() };
    // Only the sync time changes otherwise; don't rewrite a large image for that.
    if (changed) await this.persist();
    return {
      kind: upserted || deleted ? "changes" : "unchanged",
      upserted,
      deleted,
      seq: since,
      tookMs: round2(now() - started),
    };
  }

  /** Static bundle: re-download the image only when the manifest's version changed. */
  private async syncStatic(src: StaticSource, started: number): Promise<SyncReport> {
    const manifest = await src.manifest();
    const entry = Object.hasOwn(manifest.collections, this.name) ? manifest.collections[this.name] : undefined;
    if (!entry) {
      const names = Object.keys(manifest.collections);
      throw new QuantaError(
        "not_found",
        `collection "${this.name}" is not in ${src.manifestUrl}` + (names.length ? ` (it has: ${names.join(", ")})` : ""),
        404,
      );
    }
    if (this.db && this.meta.etag === entry.version) {
      this.meta = { ...this.meta, syncedAt: Date.now() };
      if (entry.display) this.meta.display = entry.display;
      return { kind: "unchanged", upserted: 0, deleted: 0, seq: this.meta.seq, tookMs: round2(now() - started) };
    }
    const bytes = await src.download(this.name, entry);
    const seq = this.meta ? this.meta.seq + 1 : 1;
    return this.install(bytes, seq, entry.version, entry.embedding ?? null, started, entry.display);
  }

  private async downloadSnapshot(http: Http, started: number): Promise<SyncReport> {
    const headers: Record<string, string> = { accept: "application/vnd.quanta.qdb" };
    const res = await http.raw("GET", `/v1/collections/${encodeURIComponent(this.name)}/snapshot`, { headers });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const seq = Number(res.headers.get("x-quanta-seq") ?? "0");
    let embedding: EmbeddingSpec | null = null;
    const eh = res.headers.get("x-quanta-embedding");
    if (eh) {
      try {
        embedding = JSON.parse(eh) as EmbeddingSpec;
      } catch {
        embedding = null;
      }
    }
    return this.install(bytes, seq, res.headers.get("etag"), embedding, started);
  }

  private async install(
    bytes: Uint8Array,
    seq: number,
    etag: string | null,
    embedding: EmbeddingSpec | null,
    started: number,
    display?: StaticDisplay,
  ): Promise<SyncReport> {
    let db: WasmQuanta;
    try {
      db = WasmQuanta.fromBytes(bytes);
    } catch (e) {
      throw new QuantaError("corrupt_snapshot", `downloaded snapshot could not be opened: ${String(e)}`);
    }
    const old = this.db;
    this.db = db;
    old?.free();
    this.embedCache.clear();
    this.meta = {
      format: 1,
      collection: this.name,
      seq,
      etag,
      embedding,
      syncedAt: Date.now(),
    };
    if (display) this.meta.display = display;
    await this.persist();
    return { kind: "snapshot", upserted: db.size, deleted: 0, seq, tookMs: round2(now() - started) };
  }

  private async persist(): Promise<void> {
    try {
      await this.storage.save(this.key, { bytes: this.db.toBytes(), meta: this.meta });
    } catch (e) {
      // Out of quota / private mode: keep working from memory.
      this.emit("error", new QuantaError("storage_failed", `could not save the local copy: ${String(e)}`));
    }
  }

  private startAuto(): void {
    const ms = this.options.intervalMs ?? 60_000;
    if (ms <= 0) return;
    const tick = () => {
      this.sync().catch(() => {});
    };
    this.timer = setInterval(tick, ms);
    // Don't keep Node processes alive just for background sync.
    (this.timer as { unref?: () => void }).unref?.();
    if (isBrowser()) {
      const onVisible = () => {
        if (document.visibilityState === "visible") tick();
      };
      window.addEventListener("online", tick);
      document.addEventListener("visibilitychange", onVisible);
      this.cleanups.push(() => {
        window.removeEventListener("online", tick);
        document.removeEventListener("visibilitychange", onVisible);
      });
    }
  }
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
