/**
 * Serverless Quanta: build a collection once, host the files anywhere static
 * (GitHub Pages, Netlify, S3, your own website, a CDN), and let every device
 * download it and search it offline. No Quanta server, no API key.
 *
 * ```ts
 * // Build (Node script, CI job, or Quanta Studio in the browser)
 * const built = await buildCollection("products", rows, { text: ["name", "description"] });
 * // -> write built.file / built.bytes and createManifest([built]) next to your site
 *
 * // Use (any web page or app)
 * const quanta = Quanta.static("https://example.com/search/");
 * const products = await quanta.sync("products");
 * const { results } = await products.search({ text: "waterproof boots" });
 * ```
 *
 * Bundle layout:
 *
 * ```text
 * search/
 *   quanta.json             manifest: one entry per collection (always revalidated)
 *   products.3f9a1c0b.qdb   index image, named by content hash (cache forever)
 * ```
 */
import { QuantaError, invalid } from "./errors.js";
import type { EmbeddingSpec, Metric } from "./types.js";
import { WasmQuanta, embedText, engineVersion, loadEngine, type WasmSource } from "./wasm.js";

export const STATIC_FORMAT = "quanta-static/1";
/** Dimension of the built-in embedder used by Quanta Cloud, Studio and the CLI. */
export const DEFAULT_DIMENSION = 512;

/** One collection in a static bundle. */
export interface StaticCollection {
  /** File holding the `.qdb` image, relative to the manifest. */
  file: string;
  /** Changes whenever the data changes (content hash). Devices re-download when it does. */
  version: string;
  /** SHA-256 of the file, hex. Checked after download when the runtime supports it. */
  sha256?: string;
  bytes: number;
  records: number;
  dimension: number;
  metric: Metric;
  embedding: EmbeddingSpec | null;
  /** Optional hints for search UIs such as `<quanta-search>`. */
  display?: StaticDisplay;
  /** Metadata fields that hold filterable values, with their kind. */
  fields?: Record<string, "string" | "number" | "boolean">;
  description?: string;
  /** ISO time the collection was built. */
  updated?: string;
}

/** Which metadata fields a search UI shows. */
export interface StaticDisplay {
  title?: string;
  subtitle?: string;
  body?: string;
  image?: string;
  url?: string;
  /** Numeric or short field shown as a badge, e.g. a price. */
  badge?: string;
}

export interface StaticManifest {
  format: typeof STATIC_FORMAT;
  /** Name of the bundle, shown by tools. */
  name?: string;
  generator?: string;
  updated?: string;
  collections: Record<string, StaticCollection>;
}

export interface StaticOptions {
  /** Per-request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Retries for failed downloads (default 2). */
  maxRetries?: number;
  /** Custom `fetch`. */
  fetch?: typeof fetch;
}

/** Where a static bundle lives. Used by `Quanta.static(url)`. */
export class StaticSource {
  /** Absolute URL of `quanta.json`. */
  readonly manifestUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(url: string | URL, o: StaticOptions = {}) {
    this.manifestUrl = resolveManifestUrl(url);
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.maxRetries = o.maxRetries ?? 2;
    const f = o.fetch ?? globalThis.fetch;
    if (typeof f !== "function") throw invalid("no fetch implementation available; pass options.fetch");
    this.fetchImpl = f.bind(globalThis);
  }

  /** Download and validate the manifest (always revalidated with the host). */
  async manifest(): Promise<StaticManifest> {
    const res = await this.get(this.manifestUrl, true);
    let m: unknown;
    try {
      m = await res.json();
    } catch {
      throw new QuantaError("invalid_manifest", `${this.manifestUrl} is not JSON`, res.status);
    }
    return validateManifest(m, this.manifestUrl);
  }

  /** Download a collection's image and check its hash. */
  async download(name: string, entry: StaticCollection): Promise<Uint8Array> {
    const url = new URL(entry.file, this.manifestUrl).toString();
    const res = await this.get(url, false);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (entry.sha256) {
      const got = await sha256Hex(bytes);
      if (got && got !== entry.sha256.toLowerCase()) {
        throw new QuantaError(
          "corrupt_snapshot",
          `${url} does not match its hash in the manifest (partial upload or stale cache?)`,
        );
      }
    }
    if (!bytes.length) throw new QuantaError("corrupt_snapshot", `${url} is empty (collection "${name}")`);
    return bytes;
  }

  private async get(url: string, revalidate: boolean): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let err: QuantaError;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const init: RequestInit = { signal: ctrl.signal };
        // The manifest is tiny and must be fresh; images are content-addressed.
        if (revalidate) init.cache = "no-cache";
        const res = await this.fetchImpl(url, init);
        if (res.ok) return res;
        err = new QuantaError(
          res.status === 404 ? "not_found" : "http_error",
          `GET ${url} failed: ${res.status} ${res.statusText}`.trim(),
          res.status,
        );
        if (res.status < 500 && res.status !== 429) throw err;
      } catch (e) {
        if (e instanceof QuantaError && !e.retryable) throw e;
        err =
          e instanceof QuantaError
            ? e
            : ctrl.signal.aborted
              ? new QuantaError("timeout", `GET ${url} timed out after ${this.timeoutMs} ms`)
              : new QuantaError("network_error", `GET ${url} failed: ${String((e as Error)?.message ?? e)}`);
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= this.maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    }
  }
}

/** Accepts `https://x/search/`, `https://x/search` or `https://x/search/quanta.json`. */
export function resolveManifestUrl(url: string | URL): string {
  let u: URL;
  try {
    const base = typeof location !== "undefined" ? location.href : undefined;
    u = new URL(String(url), base);
  } catch {
    throw invalid(`not a valid URL: ${String(url)}`);
  }
  if (!/^(https?|file):$/.test(u.protocol)) throw invalid("a static bundle URL must be http(s)");
  if (!u.pathname.endsWith(".json")) {
    u.pathname = u.pathname.replace(/\/?$/, "/") + "quanta.json";
  }
  return u.toString();
}

export function validateManifest(m: unknown, where = "manifest"): StaticManifest {
  const bad = (why: string) => new QuantaError("invalid_manifest", `${where}: ${why}`);
  if (!m || typeof m !== "object") throw bad("expected an object");
  const o = m as Partial<StaticManifest>;
  if (o.format !== STATIC_FORMAT) throw bad(`unsupported format ${JSON.stringify(o.format)} (expected "${STATIC_FORMAT}")`);
  if (!o.collections || typeof o.collections !== "object") throw bad("missing collections");
  for (const [name, c] of Object.entries(o.collections)) {
    if (!c || typeof c.file !== "string" || !c.file) throw bad(`collection "${name}" has no file`);
    if (typeof c.version !== "string" || !c.version) throw bad(`collection "${name}" has no version`);
    if (/^[a-z]+:|^\/\//i.test(c.file)) throw bad(`collection "${name}": file must be a relative path`);
  }
  return o as StaticManifest;
}

// ---------------------------------------------------------------------------
// Building bundles (browser or Node)
// ---------------------------------------------------------------------------

export type Row = Record<string, unknown>;

export interface BuildOptions {
  /**
   * What to search: field name(s) whose text is embedded, or a function.
   * Default: every string field.
   */
  text?: string | string[] | ((row: Row) => string);
  /** Field holding a unique id. Default: `id` when present, else the row number. */
  id?: string | ((row: Row, index: number) => string);
  /** Fields stored as metadata (shown in results, usable in filters). Default: all. */
  metadata?: string[] | ((row: Row) => Record<string, unknown>);
  /** Vector size of the built-in embedder (default 512). */
  dimension?: number;
  metric?: Metric;
  /** Compress vectors (PQ) once the collection is large. Default true. */
  compression?: boolean;
  /** UI hints stored in the manifest. Guessed from field names when omitted. */
  display?: StaticDisplay;
  description?: string;
  /** Custom location of `quanta_wasm_bg.wasm`. */
  wasm?: WasmSource;
  /** Progress callback, `done` of `total` rows embedded. */
  onProgress?: (done: number, total: number) => void;
}

export interface BuiltCollection {
  name: string;
  /** File name to write next to the manifest, e.g. `products.3f9a1c0b.qdb`. */
  file: string;
  bytes: Uint8Array;
  entry: StaticCollection;
  /** Rows that were skipped (no text), with the reason. */
  skipped: { index: number; reason: string }[];
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Index rows with the built-in embedder and return the `.qdb` image plus its manifest entry. */
export async function buildCollection(name: string, rows: Row[], o: BuildOptions = {}): Promise<BuiltCollection> {
  if (!NAME.test(name)) throw invalid("collection name: letters, digits, - and _ (max 64), starting with a letter or digit");
  if (!Array.isArray(rows)) throw invalid("rows must be an array of objects");
  await loadEngine(o.wasm);
  const dim = o.dimension ?? DEFAULT_DIMENSION;
  if (!Number.isInteger(dim) || dim < 8 || dim > 4096) throw invalid("dimension must be an integer between 8 and 4096");
  const metric = o.metric ?? "cosine";
  const textOf = textGetter(rows, o.text);
  const idOf = idGetter(rows, o.id);
  const metaOf = metaGetter(o.metadata);
  const db = new WasmQuanta({
    dim,
    metric,
    pq: { enabled: o.compression ?? true },
  });
  const seen = new Set<string>();
  const skipped: BuiltCollection["skipped"] = [];
  const fields: Record<string, "string" | "number" | "boolean"> = {};
  const step = Math.max(1, Math.floor(rows.length / 50));
  try {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== "object") {
        skipped.push({ index: i, reason: "not an object" });
        continue;
      }
      const text = textOf(row).trim();
      if (!text) {
        skipped.push({ index: i, reason: "no text to search" });
        continue;
      }
      let id = String(idOf(row, i) ?? "").trim();
      if (!id) id = String(i + 1);
      if (seen.has(id)) {
        skipped.push({ index: i, reason: `duplicate id "${id}"` });
        continue;
      }
      seen.add(id);
      const meta = cleanMeta(metaOf(row));
      for (const [k, v] of Object.entries(meta)) {
        const t = typeof v;
        if ((t === "string" || t === "number" || t === "boolean") && !(k in fields)) fields[k] = t as "string";
      }
      db.upsert(id, embedText(text, dim), meta);
      if (o.onProgress && (i % step === 0 || i === rows.length - 1)) {
        o.onProgress(i + 1, rows.length);
        // Let a page repaint its progress bar on big imports.
        if (rows.length > 2000) await new Promise((r) => setTimeout(r, 0));
      }
    }
    if (db.size === 0) throw invalid("no rows had text to index");
    if ((o.compression ?? true) && db.size >= 1000) {
      try {
        db.trainPq();
      } catch {
        // too few distinct vectors to train; full-precision index still works
      }
    }
    const bytes = db.toBytes();
    const hash = (await sha256Hex(bytes)) ?? fnvHex(bytes);
    const version = hash.slice(0, 12);
    const file = `${name}.${version.slice(0, 8)}.qdb`;
    const entry: StaticCollection = {
      file,
      version,
      bytes: bytes.length,
      records: db.size,
      dimension: dim,
      metric,
      embedding: builtinEmbedding(dim),
      fields,
      display: o.display ?? guessDisplay(Object.keys(fields)),
      updated: new Date().toISOString(),
    };
    if (hash.length === 64) entry.sha256 = hash;
    if (o.description) entry.description = o.description;
    return { name, file, bytes, entry, skipped };
  } finally {
    db.free();
  }
}

/** Manifest listing built collections. Write it as `quanta.json`. */
export function createManifest(collections: BuiltCollection[], o: { name?: string } = {}): StaticManifest {
  const m: StaticManifest = {
    format: STATIC_FORMAT,
    generator: `quanta-sdk (engine ${safeVersion()})`,
    updated: new Date().toISOString(),
    collections: {},
  };
  if (o.name) m.name = o.name;
  for (const c of collections) m.collections[c.name] = c.entry;
  return m;
}

/** The spec of Quanta's built-in, on-device text embedder. */
export function builtinEmbedding(dim = DEFAULT_DIMENSION): EmbeddingSpec {
  return { provider: "builtin", kind: "hash", model: `quanta-hash-v1-${dim}`, dimensions: dim, on_device: true };
}

/** Pick likely title / body / image / url / badge fields from field names. */
export function guessDisplay(fields: string[]): StaticDisplay {
  const find = (...names: string[]) =>
    fields.find((f) => names.includes(f.toLowerCase())) ??
    fields.find((f) => names.some((n) => f.toLowerCase().includes(n)));
  const d: StaticDisplay = {};
  const title = find("title", "name", "question", "heading", "subject", "label");
  const body = find("description", "summary", "answer", "body", "content", "text", "excerpt");
  const subtitle = find("category", "type", "brand", "author", "section", "tag");
  const image = find("image", "img", "thumbnail", "photo", "picture");
  const url = fields.find((f) => f !== image && /^(url|link|href|permalink|page)$|(_|\b)(url|link)$/i.test(f) && !/image|img|thumb|photo/i.test(f));
  const badge = find("price", "cost", "rating", "score");
  if (title) d.title = title;
  if (body && body !== title) d.body = body;
  if (subtitle && subtitle !== title && subtitle !== body) d.subtitle = subtitle;
  if (image) d.image = image;
  if (url) d.url = url;
  if (badge) d.badge = badge;
  return d;
}

/**
 * Parse CSV (RFC 4180: quoted fields, escaped quotes, newlines in quotes, `,` `;` or tab).
 * Returns objects keyed by the header row. Numbers and true/false are converted.
 */
export function parseCsv(text: string, o: { delimiter?: string; convert?: boolean } = {}): Row[] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const delim =
    o.delimiter ??
    [",", ";", "\t"].reduce((best, d) => (count(firstLine, d) > count(firstLine, best) ? d : best), ",");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delim) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    records.push(row);
  }
  const nonEmpty = records.filter((r) => r.some((c) => c.trim() !== ""));
  const header = (nonEmpty.shift() ?? []).map((h, i) => h.trim() || `column${i + 1}`);
  const convert = o.convert ?? true;
  return nonEmpty.map((cells) => {
    const out: Row = {};
    header.forEach((h, i) => {
      const raw = cells[i] ?? "";
      out[h] = convert ? convertCell(raw) : raw;
    });
    return out;
  });
}

/** Parse JSON or NDJSON into rows: an array, `{data|items|records|rows: [...]}`, or one object per line. */
export function parseJsonRows(text: string): Row[] {
  const t = text.trim();
  if (!t) return [];
  try {
    const v = JSON.parse(t) as unknown;
    if (Array.isArray(v)) return v as Row[];
    if (v && typeof v === "object") {
      for (const k of ["data", "items", "records", "rows", "results", "products", "documents", "docs"]) {
        const a = (v as Record<string, unknown>)[k];
        if (Array.isArray(a)) return a as Row[];
      }
      const arrays = Object.values(v as object).filter(Array.isArray);
      if (arrays.length === 1) return arrays[0] as Row[];
      return [v as Row];
    }
  } catch {
    // maybe NDJSON
  }
  const lines = t.split(/\r?\n/).filter((l) => l.trim());
  try {
    return lines.map((l) => JSON.parse(l) as Row);
  } catch {
    throw invalid("not valid JSON or NDJSON");
  }
}

// ----- helpers -----

function count(s: string, d: string): number {
  return s.split(d).length - 1;
}

function convertCell(raw: string): unknown {
  const s = raw.trim();
  if (s === "") return "";
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === "true";
  if (/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(s)) return Number(s);
  return raw;
}

function textGetter(rows: Row[], t: BuildOptions["text"]): (row: Row) => string {
  if (typeof t === "function") return (r) => String(t(r) ?? "");
  let fields: string[];
  if (t === undefined) {
    const keys = new Set<string>();
    for (const r of rows.slice(0, 50)) {
      for (const [k, v] of Object.entries(r ?? {})) if (typeof v === "string" && !/^(id|_id|url|link|href|image|img)$/i.test(k)) keys.add(k);
    }
    fields = [...keys];
  } else fields = Array.isArray(t) ? t : [t];
  return (r) =>
    fields
      .map((f) => r[f])
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => (Array.isArray(v) ? v.join(", ") : String(v)))
      .join(". ");
}

function idGetter(rows: Row[], id: BuildOptions["id"]): (row: Row, i: number) => unknown {
  if (typeof id === "function") return id;
  const field = id ?? (rows.some((r) => r && "id" in r) ? "id" : undefined);
  return field ? (r, i) => r[field] ?? i + 1 : (_r, i) => i + 1;
}

function metaGetter(m: BuildOptions["metadata"]): (row: Row) => Record<string, unknown> {
  if (typeof m === "function") return m;
  if (Array.isArray(m)) return (r) => Object.fromEntries(m.filter((k) => k in r).map((k) => [k, r[k]]));
  return (r) => ({ ...r });
}

/** Metadata must be JSON: drop undefined / functions, keep the rest. */
function cleanMeta(m: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m ?? {})) {
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    out[k] = v;
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  let subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!subtle) {
    try {
      const mod = "node:crypto"; // a variable, so browser bundlers leave it alone
      const nodeCrypto = (await import(/* @vite-ignore */ mod)) as { webcrypto?: Crypto };
      subtle = nodeCrypto.webcrypto?.subtle;
    } catch {
      subtle = undefined;
    }
  }
  if (!subtle) return null; // e.g. plain-http pages: skip the check, the version still guards freshness
  const digest = await subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fnvHex(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const b of bytes) {
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function safeVersion(): string {
  try {
    return engineVersion();
  } catch {
    return "unknown";
  }
}
