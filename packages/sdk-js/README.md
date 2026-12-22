# quanta-search

JavaScript / TypeScript SDK for **Quanta**: instant AI search that runs on the user's device and keeps working offline.

- **No server** (static files on any host): build a collection once, host it on GitHub Pages, Netlify or your website, and search it on every device. No API key.
- **In your app** with **Quanta Cloud** (web, PWA, Capacitor/Ionic, Electron): keep a synced copy on the device, updated in seconds.
- **On your backend** (Node.js, Bun, Deno, edge functions): create collections, add and delete records, and search in the cloud.
- **`<quanta-search>`**: a complete search box for any web page, in one tag.

```bash
npm install https://vijendramane.github.io/Quanta/assets/sdk/quanta-search-0.2.0.tgz
```

## No server: static bundles

Build a bundle from a CSV or JSON file (or use [Quanta Studio](https://vijendramane.github.io/Quanta/studio.html) in the browser):

```bash
npx -y -p https://vijendramane.github.io/Quanta/assets/sdk/quanta-search-0.2.0.tgz quanta-build products.csv --out public/search --text name,description
```

Search it from any page or app:

```ts
import { Quanta } from "quanta-search";

const products = await Quanta.static("/search/").sync("products"); // downloads once, then offline
const { results } = await products.search({ text: "boots for wet hikes", k: 5, filter: { in_stock: true } });
```

Or drop in the ready-made search box:

```html
<script type="module" src="https://vijendramane.github.io/Quanta/assets/quanta-search.js"></script>
<quanta-search src="/search/" collection="products" placeholder="Search products"></quanta-search>
```

Devices re-check `quanta.json` on launch, every minute and when they come back online, and download the index again only when its version changed (each file is checked against its SHA-256). Build from code with `buildCollection(name, rows, options)` + `createManifest([...])` (browser or Node) or `writeStaticBundle(dir, [...])` from `quanta-search/node`. Details: [static bundles](../../apps/website/src/docs/04-static-bundles.md), [search widget](../../apps/website/src/docs/07-embed.md).

## Two kinds of key

| Key | Starts with | Use it in | It can |
| --- | --- | --- | --- |
| Secret | `qk_secret_` | your **server** only | everything: create collections, write, delete, search |
| Publishable | `qk_public_` | your **app** (it is visible to users) | read only: sync and search |

Create keys in the Quanta console under **Project → API keys**. A publishable key can be limited to certain collections and website origins. The SDK refuses to use a secret key inside a web page.

## In your app: sync once, search offline

```ts
import { Quanta } from "quanta-search";

const quanta = new Quanta({
  apiKey: "qk_public_...",
  baseUrl: "https://api.your-quanta.com",
});

// The first launch downloads the collection. Later launches open the saved copy
// at once and refresh it in the background.
const products = await quanta.sync("products");

const { results } = await products.search({
  text: "waterproof hiking boots",
  k: 5,
  filter: { in_stock: true, price: { $lte: 150 } },
});
// results: [{ id, score, distance, metadata }, ...]
```

What happens on the device:

1. **First launch.** The SDK downloads a compact snapshot of the collection and stores it. Browsers use IndexedDB.
2. **Searches** run on the device with the Quanta engine (WebAssembly). They need no network and send no query to any server.
3. **Updates.** About once a minute, when the device comes back online, and when the app returns to the foreground, the SDK asks the server only for what changed since its last sync.
4. **Without internet** the saved copy keeps working. Sync errors arrive as `"error"` events and the local data is never lost.

```ts
products.on("change", (r) => console.log(`+${r.upserted} −${r.deleted}, now at seq ${r.seq}`));
products.on("error", (e) => console.warn("sync will retry:", e.message));

await products.sync();         // force a refresh (e.g. pull-to-refresh)
products.size;                 // records on the device
products.lastSyncedAt;         // Date
products.get("p1");            // { id, metadata }
products.close();              // stop background sync
await products.clear();        // also delete the local copy (e.g. on logout)
```

### Text search with no internet

Whether text search works offline depends on how the collection turns text into vectors:

| The collection's embedding | Text search offline? |
| --- | --- |
| Built-in (`builtin`, the default) | **Yes.** The device embeds the query itself. |
| A server model (e.g. bge-small through an OpenAI-compatible API) | Only queries already searched once (they are cached). Pass `embed` to use an on-device model. |
| Bring-your-own vectors (`embedding: "none"`) | Search with `vector`, or pass `embed`. |

```ts
const articles = await quanta.sync("articles", {
  embed: async (text) => myOnDeviceModel.embed(text), // must match the collection's model
});
articles.offlineText; // true
```

### Options

```ts
await quanta.sync("products", {
  storage: new IndexedDBStorage("my-app"), // or MemoryStorage, FileStorage (node), or your own
  intervalMs: 60_000,                      // 0 = only when you call sync()
  pageSize: 500,                           // changes per request while catching up
  embed: undefined,                        // custom query embedder
  embedCacheSize: 256,
  wasm: "/static/quanta_wasm_bg.wasm",     // serve the engine yourself (CDN, strict CSP)
});
```

Bundlers (Vite, webpack 5, esbuild, Next.js, Rollup) pick up the `.wasm` file automatically. In a native Android or iOS app, wrap your web app with Capacitor or Ionic: it runs unchanged. Native Kotlin, Swift, React Native and Flutter SDKs are planned.

## On your backend

```ts
import { Quanta } from "quanta-search";

const quanta = new Quanta({ apiKey: process.env.QUANTA_SECRET_KEY!, baseUrl: process.env.QUANTA_URL! });

await quanta.createCollection({ name: "products", description: "Shop catalogue" });

const products = quanta.collection("products");
await products.upsert([
  { id: "p1", text: "Trail running shoes", metadata: { price: 89, in_stock: true } },
  { id: "p2", text: "Insulated winter jacket", metadata: { price: 199, in_stock: false } },
]); // large arrays are sent in batches of 500

await products.delete(["p2"]);
const { results } = await products.search({ text: "running", k: 3 });
const record = await products.get("p1", { includeVector: true });
const vectors = await products.embed(["hello"], { purpose: "document" });
```

Bring your own embeddings:

```ts
await quanta.createCollection({ name: "images", embedding: "none", dimension: 512, metric: "cosine" });
await quanta.collection("images").upsert([{ id: "img1", vector: clipVector, metadata: { album: "trip" } }]);
```

Server-side sync works too. `FileStorage` keeps the copy on disk, which suits edge workers and Electron:

```ts
import { Quanta, FileStorage } from "quanta-search/node";
const local = await quanta.sync("products", { storage: new FileStorage("./.quanta") });
```

## Errors

Every failure is a `QuantaError` with these fields:

- `status`: the HTTP status, or 0 if the request never reached the server.
- `code`: for example `unauthorized`, `forbidden`, `not_found`, `invalid_request`, `limit_exceeded`, `rate_limited`, `embedding_failed`, `network_error`, `timeout`, `offline` or `invalid_argument`.
- `message`: a readable explanation.
- `retryable`: whether trying again later can succeed.

Reads are retried automatically (two retries with backoff that follows `Retry-After`). Writes are retried only when the server never received them.

## Filters

```ts
{ category: "shoes" }                            // equals
{ price: { $gte: 50, $lte: 100 } }               // ranges: $gt $gte $lt $lte
{ brand: { $in: ["acme", "zen"] } }              // $in / $nin
{ $or: [{ color: "red" }, { sale: true }] }      // $and / $or / $not
{ discontinued: { $ne: true } }
```

## Development

```bash
bash ../../scripts/build-wasm.sh    # builds the engine into ./wasm
cargo build -p quanta-server        # the tests start a real server
npm install && npm test             # unit, end-to-end, and Chromium tests
```
