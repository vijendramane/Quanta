---
title: Static bundles
nav: Static bundles
group: Guides
description: How serverless Quanta works: the bundle format, building from code or the command line, automatic rebuilds with GitHub Actions, caching and updates.
---

A **static bundle** is a folder that any web host can serve. It is what Quanta Studio downloads, and what the SDK, the [search widget](embed.html) and your apps read with no Quanta server.

```text
search/
  quanta.json              manifest: collections and their versions
  products.6d3ccb41.qdb    one index per collection, named after its content
  help.0a91e2f7.qdb
```

## How devices stay up to date

1. The app asks for `quanta.json`, always revalidating it with the host (it is tiny).
2. If the collection's `version` matches the copy on the device, nothing else is downloaded.
3. If it changed, the device downloads the new `.qdb` file once, checks its SHA-256, swaps it in and saves it for offline use.

Index files are named after their content, so hosts and CDNs can cache them forever, and a half-finished upload can never be mistaken for a new version.

## Build from the command line

The SDK includes a builder. It reads CSV, TSV, JSON or NDJSON:

```bash
npx -y -p {{sdkUrl}} quanta-build products.csv --out public/search --text name,description
```

| Option | Default | What it does |
| --- | --- | --- |
| `--out` | `./quanta` | Bundle folder. Other collections already in it are kept. |
| `--name` | file name | Collection name. |
| `--text` | all text columns | Columns people search in. |
| `--id` | `id` or row number | Column with a unique id. |
| `--metadata` | all columns | Columns kept for display and filters. |
| `--title` | guessed | Column shown as the result title. |
| `--currency` | none | Show the badge as money: `USD`, `EUR`, `INR`… |
| `--no-compression` | gzip on | Write the index without gzip (several times larger). |

## Build from code

```js
import { buildCollection, writeStaticBundle } from "quanta-search/node";

const rows = await db.query("select id, title, body, category, url from articles");
const built = await buildCollection("articles", rows, {
  text: ["title", "body"],
  display: { title: "title", body: "body", subtitle: "category", url: "url" },
});
await writeStaticBundle("public/search", [built]);
```

`buildCollection` also runs in the browser (that is what Studio uses). It returns the `.qdb` bytes and the manifest entry; `createManifest([...])` makes `quanta.json`.

## Rebuild automatically with GitHub Actions

Keep your CSV in the repository. Every push rebuilds the search and publishes it with GitHub Pages, for free:

```yaml
# .github/workflows/search.yml
name: Search
on: { push: { branches: [main] } }
permissions: { contents: read, pages: write, id-token: write }
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx -y -p {{sdkUrl}} quanta-build data/products.csv --out site/search --text name,description
      - uses: actions/upload-pages-artifact@v3
        with: { path: site }
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment: { name: github-pages }
    steps:
      - uses: actions/deploy-pages@v4
```

## Use it from the SDK

```js
import { Quanta } from "quanta-search";

const quanta = Quanta.static("https://example.com/search/");
const articles = await quanta.sync("articles", { intervalMs: 5 * 60_000 });

articles.on("change", () => rerender());          // a new version arrived
const { results } = await articles.search({
  text: "how do I change my plan",
  k: 5,
  filter: { category: "billing" },
});
```

The returned collection is the same `SyncedCollection` the cloud mode uses: `search`, `get`, `ids`, `size`, `version`, events, and offline storage in IndexedDB (browsers), memory, or `FileStorage` (Node, Electron).

## Manifest format

```json
{
  "format": "quanta-static/1",
  "collections": {
    "products": {
      "file": "products.6d3ccb41.qdb",
      "version": "6d3ccb41a2f0",
      "sha256": "6d3ccb41a2f0…",
      "bytes": 96402,
      "records": 40,
      "dimension": 512,
      "metric": "cosine",
      "embedding": { "provider": "builtin", "kind": "hash", "model": "quanta-hash-v1-512", "dimensions": 512, "on_device": true },
      "display": { "title": "name", "body": "description", "subtitle": "category", "badge": "price" },
      "fields": { "name": "string", "price": "number", "in_stock": "boolean" }
    }
  }
}
```

## Hosting notes

- **Same site:** nothing to configure.
- **Another domain:** the host must send `Access-Control-Allow-Origin` for the folder. GitHub Pages, Netlify, Cloudflare Pages and most CDNs do by default.
- **Size and speed**, measured with the default settings (a visitor downloads the file once per version):

  | Records | Words per record | Download | Build time |
  | --- | --- | --- | --- |
  | 1,000 | about 20 | 0.7 MB | under 1 s |
  | 10,000 | about 20 | 6.6 MB | 7 s |
  | 10,000 | about 65 | 14 MB | 8 s |
  | 20,000 | about 35 | 19 MB | 15 s |

  On the device the index is unpacked to about 2.4 KB per record, plus your metadata (about 50 MB for 20,000 records), so 20,000 is a sensible ceiling for phones. `--dimension 256` halves that, with slightly rougher matching. For more, use [Quanta Cloud](quickstart.html), which sends only what changed.
- **Privacy:** anyone who can open your site can download the bundle, as with any public page. Keep private data in [Quanta Cloud](how-it-works.html), where keys control who can read each collection.
