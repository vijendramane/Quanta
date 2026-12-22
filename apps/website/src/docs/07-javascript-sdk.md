---
title: JavaScript SDK
group: Reference
description: quanta-search for browsers, PWAs, hybrid mobile apps, Node.js, Bun and Deno.
---

```bash
npm install {{sdkUrl}}
```

**Vite** (its dev server moves packages away from their WebAssembly file) needs one setting. Production builds work either way:

```js
// vite.config.js
export default { optimizeDeps: { exclude: ["quanta-search"] } };
```

## Create a client

```ts
import { Quanta } from "quanta-search";

const quanta = new Quanta({
  apiKey: "qk_public_…",          // or a secret key on servers
  baseUrl: "{{apiUrl}}",
  timeoutMs: 30_000,              // per request (optional)
  maxRetries: 2,                  // automatic retries for reads (optional)
  fetch: customFetch,             // optional, e.g. for proxies or tests
});
```

The SDK refuses a secret key inside a web page.

## No server: static bundles

`Quanta.static(url)` reads collections published as plain files (by [Studio]({{base}}studio.html), `quanta-build` or `buildCollection`). No API key is needed.

```js
const quanta = Quanta.static("https://example.com/search/");
await quanta.listCollections();                  // from quanta.json
const products = await quanta.sync("products");  // same SyncedCollection as below
products.isStatic;  // true
products.version;   // version on the device; changes when you publish
```

Building bundles: `buildCollection(name, rows, options)`, `createManifest(built[])`, `parseCsv(text)` and `parseJsonRows(text)` work in browsers and Node; `writeStaticBundle(dir, built[])` (from `quanta-search/node`) writes the folder. See [static bundles](static-bundles.html).

## Sync a collection to the device

```ts
const products = await quanta.sync("products", options);
```

It resolves when a local copy is ready: at once if one was saved before (it then refreshes in the background), otherwise after the first download.

| Option | Default | Meaning |
| --- | --- | --- |
| `storage` | IndexedDB in browsers, memory elsewhere | Where the copy is kept. `MemoryStorage`, `IndexedDBStorage(name)`, `FileStorage(dir)` from `quanta-search/node`, or your own `{ load, save, remove }`. |
| `intervalMs` | `60000` | Background refresh interval; `0` turns automatic refresh off |
| `pageSize` | server maximum | Changes per request while catching up |
| `embed` | – | `(text) => vector` for on-device query embedding |
| `embedCacheSize` | `256` | Query embeddings remembered for offline reuse |
| `wasm` | next to the SDK | URL or bytes of `quanta_wasm_bg.wasm`, for CDNs or a strict CSP |

### `SyncedCollection`

| Member | Description |
| --- | --- |
| `search({ text \| vector, k = 10, filter, ef, exact, includeMetadata = true })` | Local search. Returns `{ results, tookMs, source: "local" }`. |
| | Up to about 20,000 records every record is compared, so results are exact; above that the index is used (tune it with `ef`, or force either with `exact`). Search returns the *nearest* records even when none is a good match: check `score` if you need a cutoff. |
| `get(id, { includeVector })` | A record from the device, or `null` |
| `ids()` | All ids on the device |
| `sync()` | Fetch changes now. Returns `{ kind: "snapshot" \| "changes" \| "unchanged", upserted, deleted, seq, tookMs }`. |
| `on("change" \| "sync" \| "error", fn)` | Subscribe; returns an unsubscribe function |
| `size`, `dimension`, `seq`, `lastSyncedAt`, `embedding`, `offlineText` | State |
| `close()` | Stop background sync |
| `clear()` | Stop and delete the local copy |

Results look like `{ id, score, distance, metadata }`. `score` is cosine similarity (1 = identical) for cosine collections, the dot product for dot collections, and absent for L2.

## Cloud operations

```ts
const products = quanta.collection("products");   // no local copy

await products.search({ text: "boots", k: 5, filter: { in_stock: true } }); // source: "cloud"
await products.get("sku-1", { includeVector: true });
await products.info();                             // size, model, index settings

// Secret key only:
await products.upsert(records, { batchSize: 500, storeText: true });
await products.delete(["sku-1", "sku-2"]);
await products.embed(["some text"], { purpose: "document" });

await quanta.listCollections();
await quanta.createCollection({ name: "faq", description: "Help center", embedding: "default" });
await quanta.deleteCollection("faq");
await quanta.me();                                 // project and key info
```

`upsert` records: `{ id, text?, vector?, metadata? }`.

## Errors

Everything throws `QuantaError`:

| Property | Meaning |
| --- | --- |
| `status` | HTTP status; `0` if the server wasn't reached |
| `code` | `unauthorized`, `forbidden`, `not_found`, `invalid_request`, `conflict`, `limit_exceeded`, `rate_limited`, `embedding_failed`, `internal_error`, plus SDK codes `network_error`, `timeout`, `offline`, `invalid_argument`, `aborted` |
| `message` | Human-readable explanation |
| `retryable` | `true` for network errors, 429 and 5xx |
| `retryAfter` | Seconds, when the server sent `Retry-After` |

Reads and searches retry automatically with backoff. Writes retry only if the request never reached the server.

## Bundlers and runtimes

- **Vite, webpack 5, esbuild, Rollup, Next.js:** the `.wasm` file is picked up automatically through `new URL(…, import.meta.url)`.
- **Node.js 18+, Bun, Deno:** the engine is read from the package.
- **Strict CSP:** allow `'wasm-unsafe-eval'` in `script-src`.
