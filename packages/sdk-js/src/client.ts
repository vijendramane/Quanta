import { invalid } from "./errors.js";
import { Http, type HttpOptions } from "./http.js";
import { StaticSource, type StaticCollection, type StaticManifest, type StaticOptions } from "./static.js";
import { SyncedCollection, type SyncOptions } from "./synced.js";
import type {
  Collection,
  CreateCollectionOptions,
  Metadata,
  RecordInput,
  SearchOptions,
  SearchResult,
  StoredRecord,
  WriteResult,
} from "./types.js";
import { toArray } from "./vector.js";

export type QuantaOptions = HttpOptions;

/**
 * Entry point.
 *
 * ```ts
 * // In your app (publishable key): sync once, then search offline.
 * const quanta = new Quanta({ apiKey: "qk_public_...", baseUrl: "https://api.example.com" });
 * const products = await quanta.sync("products");
 * const { results } = await products.search({ text: "waterproof hiking boots", k: 5 });
 *
 * // On your server (secret key): manage data.
 * const admin = new Quanta({ apiKey: process.env.QUANTA_SECRET_KEY!, baseUrl });
 * await admin.collection("products").upsert([{ id: "p1", text: "Trail boots", metadata: { price: 89 } }]);
 * ```
 */
export class Quanta {
  readonly http: Http;

  constructor(options: QuantaOptions) {
    this.http = new Http(options);
  }

  /**
   * Serverless mode: use collections published as static files (by Quanta Studio,
   * the `quanta-build` command, or `buildCollection`). No server and no API key.
   *
   * ```ts
   * const quanta = Quanta.static("https://you.github.io/site/search/");
   * const docs = await quanta.sync("docs"); // downloads once, then works offline
   * ```
   */
  static static(url: string | URL, options: StaticOptions = {}): StaticQuanta {
    return new StaticQuanta(url, options);
  }

  /** The project and permissions of this key. */
  me(): Promise<{
    project: { id: string; name: string };
    key: { id: string; kind: "secret" | "publishable"; collections: string[] | null };
  }> {
    return this.http.json("GET", "/v1/me");
  }

  /** Collections this key can read. */
  async listCollections(): Promise<Collection[]> {
    const r = await this.http.json<{ collections: Collection[] }>("GET", "/v1/collections");
    return r.collections;
  }

  /** Create a collection (secret key). */
  createCollection(options: CreateCollectionOptions): Promise<Collection> {
    return this.http.json("POST", "/v1/collections", { body: options });
  }

  /** Delete a collection and all of its records (secret key). */
  async deleteCollection(name: string): Promise<void> {
    await this.http.json("DELETE", `/v1/collections/${seg(name)}`);
  }

  /** Work with a collection through the cloud API (no local copy). */
  collection(name: string): RemoteCollection {
    return new RemoteCollection(this.http, name);
  }

  /**
   * Keep a copy of a collection on this device and search it locally, offline.
   * Resolves once a local copy is ready: immediately when one was saved earlier
   * (it then refreshes in the background), otherwise after the first download.
   */
  sync(name: string, options: SyncOptions = {}): Promise<SyncedCollection> {
    return SyncedCollection.open(this.http, name, options);
  }
}

/** Collections published as static files. Create with `Quanta.static(url)`. */
export class StaticQuanta {
  readonly source: StaticSource;

  constructor(url: string | URL, options: StaticOptions = {}) {
    this.source = new StaticSource(url, options);
  }

  /** URL of the bundle's `quanta.json`. */
  get manifestUrl(): string {
    return this.source.manifestUrl;
  }

  /** The bundle's manifest, fetched fresh. */
  manifest(): Promise<StaticManifest> {
    return this.source.manifest();
  }

  /** Collections in the bundle, by name. */
  async listCollections(): Promise<(StaticCollection & { name: string })[]> {
    const m = await this.source.manifest();
    return Object.entries(m.collections).map(([name, c]) => ({ name, ...c }));
  }

  /**
   * Copy a collection to this device and search it offline. Later calls re-check the
   * manifest (on an interval, when the device comes online, when the app is reopened)
   * and download the file again only when it changed.
   */
  sync(name: string, options: SyncOptions = {}): Promise<SyncedCollection> {
    return SyncedCollection.open(this.source, name, options);
  }
}

/** A collection accessed over the network. */
export class RemoteCollection {
  constructor(
    private readonly http: Http,
    readonly name: string,
  ) {
    if (!name) throw invalid("collection name is required");
  }

  private path(suffix = ""): string {
    return `/v1/collections/${seg(this.name)}${suffix}`;
  }

  /** Collection details: size, embedding model, index settings. */
  info(): Promise<Collection> {
    return this.http.json("GET", this.path());
  }

  /**
   * Add or replace records (secret key). Text is embedded on the server; pass `vector`
   * instead to bring your own embeddings. Batches are split automatically.
   */
  async upsert(
    records: RecordInput[],
    options: { storeText?: boolean; batchSize?: number } = {},
  ): Promise<WriteResult & { upserted: number }> {
    if (!Array.isArray(records)) throw invalid("records must be an array");
    const size = options.batchSize ?? 500;
    let upserted = 0;
    let seq = 0;
    for (let i = 0; i < records.length || i === 0; i += size) {
      const batch = records.slice(i, i + size).map((r) => {
        const out: Record<string, unknown> = { id: r.id };
        if (r.text !== undefined) out.text = r.text;
        if (r.vector !== undefined) out.vector = toArray(r.vector);
        if (r.metadata !== undefined) out.metadata = r.metadata;
        return out;
      });
      if (batch.length === 0) break;
      const body: Record<string, unknown> = { records: batch };
      if (options.storeText !== undefined) body.store_text = options.storeText;
      const r = await this.http.json<{ upserted: number; seq: number }>("POST", this.path("/records"), { body });
      upserted += r.upserted;
      seq = r.seq;
    }
    return { upserted, seq };
  }

  /** Delete records by id (secret key). */
  delete(ids: string[]): Promise<WriteResult & { deleted: number }> {
    return this.http.json("POST", this.path("/records/delete"), { body: { ids }, idempotent: true });
  }

  /** Fetch one record, or `null` if it does not exist. */
  async get(id: string, options: { includeVector?: boolean } = {}): Promise<StoredRecord | null> {
    try {
      return await this.http.json<StoredRecord>("GET", this.path(`/records/${seg(id)}`), {
        query: { include_vector: options.includeVector ? "true" : undefined },
      });
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }

  /** Search on the server. */
  async search(options: SearchOptions & { includeVectors?: boolean }): Promise<SearchResult> {
    const body: Record<string, unknown> = { k: options.k ?? 10 };
    if (options.text !== undefined) body.text = options.text;
    if (options.vector !== undefined) body.vector = toArray(options.vector);
    if (options.filter !== undefined) body.filter = options.filter;
    if (options.ef !== undefined) body.ef = options.ef;
    if (options.exact) body.exact = true;
    if (options.includeMetadata === false) body.include_metadata = false;
    if (options.includeVectors) body.include_vectors = true;
    const r = await this.http.json<{ results: SearchResult["results"]; took_ms: number }>(
      "POST",
      this.path("/search"),
      { body, idempotent: true },
    );
    return { results: r.results, tookMs: r.took_ms, source: "cloud" };
  }

  /** Embed texts with the collection's model. `document` purpose needs a secret key. */
  async embed(texts: string[], options: { purpose?: "query" | "document" } = {}): Promise<Float32Array[]> {
    const r = await this.http.json<{ embeddings: number[][] }>("POST", this.path("/embed"), {
      body: { texts, purpose: options.purpose ?? "query" },
      idempotent: true,
    });
    return r.embeddings.map((v) => Float32Array.from(v));
  }
}

function seg(s: string): string {
  return encodeURIComponent(s);
}

export type { Metadata };
