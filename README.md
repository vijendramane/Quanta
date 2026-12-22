# Quanta

**Semantic search that runs on your users' devices: phones, browsers and edge hardware.**

Quanta Website: [Quanta](https://vijendramane.github.io/Quanta/)

Quanta has three parts:

* **No server needed.** [Quanta Studio](https://vijendramane.github.io/Quanta/studio.html) turns a CSV or
  JSON file into a search index in your browser. Host the two files anywhere free (GitHub Pages, Netlify,
  your website) and add `<quanta-search src="search/">` to any page: instant, offline AI search with no
  backend at all. The same bundle works from the SDK (`Quanta.static(url)`) and the `quanta-build` CLI.
* **Quanta Cloud**, for live data: a hosted (or self-hosted) service with a console, API keys and a a hosted (or self-hosted) service with a console, API keys and a
  JavaScript SDK. A business puts its products, help articles or documents into Quanta once; every
  installed app keeps a synced copy and searches it on the device in a few milliseconds, even offline.
* **The Quanta engine** underneath: a tiny embedded vector database (HNSW + product quantization,
  disk-backed, crash-safe) for Rust, Python and WebAssembly.

![Quanta website](docs/screenshots/website-home.jpg)

![Quanta Studio](docs/screenshots/website-studio.jpg)

## Quanta Cloud

| | |
|---|---|
| **Console** | Sign up (email, Google or GitHub), create projects, import CSV/JSON, test searches, manage keys, watch usage and activity. Works on phones and installs as an app. |
| **Offline sync** | Apps download a collection once, then only the changes. Search keeps working without a connection. |
| **Keys** | Secret keys for your servers (write), publishable keys for apps (read-only), optionally limited to specific collections. |
| **Embeddings** | Built-in on-device text embedder, any OpenAI-compatible model (OpenAI, a self-hosted model via TEI, Ollama, ...), or your own vectors. |
| **Operations** | One Docker image, automatic HTTPS with Caddy, automatic backups, health checks, Prometheus metrics, JSON logs, rate limits. |

```ts
import { Quanta } from "quanta-search";

const quanta = new Quanta({ apiKey: "qk_public_…", baseUrl: "https://quanta.yourcompany.com" });
const products = await quanta.sync("products");             // downloads once, then keeps it updated
const { results } = await products.search({ text: "waterproof boots", filter: { in_stock: true } });
```

| Console | Search playground | Phone |
|---|---|---|
| ![](docs/screenshots/console-overview.png) | ![](docs/screenshots/console-search.png) | ![](docs/screenshots/console-mobile-overview.png) |

**Run it on your computer** (Rust and Node 22):

```bash
(cd apps/console && npm ci && npm run build)
QUANTA_SERVER__CONSOLE_DIR=apps/console/dist cargo run --release -p quanta-server
# open http://localhost:8080 – verification links are printed in the terminal
```

**Deploy it** on any Linux server with Docker (Hetzner, DigitalOcean, ...):

```bash
git clone https://github.com/vijendramane/Quanta.git && cd Quanta/deploy
cp .env.example .env && cp quanta.example.toml quanta.toml   # set your domain in .env
docker compose up -d --build                                 # HTTPS, backups and health checks included
```

Guides on the website (built from [`apps/website`](apps/website)): [quickstart with no server](apps/website/src/docs/01-no-server.md),
[search widget](apps/website/src/docs/07-embed.md), [static bundles](apps/website/src/docs/04-static-bundles.md), [how it works](apps/website/src/docs/02-how-it-works.md),
[cloud quickstart](apps/website/src/docs/01-quickstart.md), [mobile apps](apps/website/src/docs/03-mobile-apps.md),
[JavaScript SDK](packages/sdk-js/README.md), [REST API](apps/website/src/docs/08-rest-api.md),
[self-hosting](apps/website/src/docs/09-self-hosting.md), [configuration](apps/website/src/docs/10-configuration.md).

## The engine

| | |
|---|---|
| **HNSW index** | Graph-based approximate nearest-neighbour search; recall matches the reference `hnswlib` implementation on identical data. |
| **Product quantization** | Vectors compressed 8× by default (16×/32× optional). Search walks the graph on compact codes and re-ranks with full-precision vectors. |
| **Disk-backed** | One `.qdb` file, memory-mapped: full vectors stay on disk until a query needs them. |
| **Crash-safe** | Write-ahead log with checksums; a crash or power cut never corrupts the database or loses an acknowledged write. |
| **Metadata filters** | MongoDB-style JSON filters (`{"year": {"$gte": 2020}}`) applied *during* search, never post-filtered down to zero results. |
| **SIMD** | AVX2+FMA (x86), NEON (ARM: Raspberry Pi, phones, Apple Silicon) and WebAssembly SIMD128, chosen automatically. |
| **Everywhere** | Rust crate, Python package (NumPy) and a JavaScript/WebAssembly module — all reading and writing the same file format. |

## Quick start

### Rust

```rust
use quanta::{Config, Database, Filter, Metric, SearchOptions};
use serde_json::json;

let mut db = Database::open("vectors.qdb", Some(Config::new(384, Metric::Cosine)))?;
db.upsert("doc-1", &embedding, Some(json!({"lang": "en", "year": 2024})))?;

let hits = db.search(&query, &SearchOptions::new(5)
    .filter(Filter::parse(&json!({"year": {"$gte": 2020}}))?))?;
for h in hits {
    println!("{} {:.3} {:?}", h.id, h.distance, h.metadata);
}
db.close()?;
```

### Python

```python
import numpy as np, quanta

with quanta.Database("vectors.qdb", dim=384) as db:          # created if missing
    db.upsert_batch(ids, embeddings, [{"lang": "en"} for _ in ids])   # embeddings: (n, 384) array
    for hit in db.search(query, k=5, filter={"lang": "en"}):
        print(hit.id, hit.distance, hit.metadata)
```

### JavaScript (browser or Node)

```js
import init, { Quanta } from "./pkg/quanta_wasm.js";
await init();

const db = new Quanta({ dim: 384, metric: "cosine" });
db.upsert("doc-1", embedding /* Float32Array */, { lang: "en" });
const hits = db.search(query, 5, { filter: { lang: "en" } });
const bytes = db.toBytes();   // save to IndexedDB, download as .qdb, ...
```

## Benchmarks

100,000 clustered 128-dim vectors, 500 queries, k = 10, single thread, x86-64 (AVX2), recall measured
against exact search. Reproduce with `cargo run --release --example bench -- --n 100000 --dim 128 --queries 500`.

| index | ef | recall@10 | queries/s | p50 latency | RAM on the search path |
|---|---:|---:|---:|---:|---:|
| HNSW (f32 vectors) | 64 | 0.988 | 11,421 | 0.08 ms | 79.5 MiB |
| HNSW (f32 vectors) | 128 (default) | 0.998 | 6,999 | 0.14 ms | 79.5 MiB |
| **HNSW + PQ (8×, default)** | 64 | 0.990 | 2,070 | 0.48 ms | **25.3 MiB** |
| **HNSW + PQ (8×, default)** | 128 (default) | 0.997 | 1,838 | 0.55 ms | **25.3 MiB** |

With PQ the full vectors (48.8 MiB here) stay in the memory-mapped file; only the codes and the graph
need RAM. On identical data, Quanta's HNSW reaches the same recall as `hnswlib` with the same settings
(M = 16, ef_construction = 200): 0.921 / 0.984 / 0.999 at ef 32 / 64 / 128 for hnswlib, 0.920 / 0.984 /
0.995 for Quanta. In the browser (Chromium, WebAssembly SIMD128), 20,000 128-dim vectors with PQ reach
recall@10 = 1.000 at 0.13–0.26 ms per query (screenshot below).

These are synthetic clustered vectors; real embedding sets behave similarly but always measure on your
own data — `bench` reads standard `.fvecs` files (e.g. SIFT1M) via `--base` / `--query`.

![Native benchmark](docs/screenshots/07-native-benchmark.png)

## Demo

```bash
./scripts/build-wasm.sh      # needs: rustup target add wasm32-unknown-unknown
                             #        cargo install wasm-bindgen-cli --version 0.2.130
./scripts/serve.sh           # open http://localhost:8765
```

The website publishes this demo as the *engine lab* at `/lab/`.

The demo indexes documents (a 60-document sample, or your own JSON/CSV/TXT file), searches them with
filters, benchmarks recall and latency on your device, and saves/loads databases to browser storage or
`.qdb` files — including files written by the Rust or Python library.

| Filtered search | Live benchmark | Storage |
|---|---|---|
| ![](docs/screenshots/02-filtered-search.png) | ![](docs/screenshots/03-benchmark.png) | ![](docs/screenshots/04-storage.png) |

## Documentation

**[docs/RUN_AND_DEPLOY.md](docs/RUN_AND_DEPLOY.md)** is the step-by-step guide to running Quanta on your
computer and putting the browser demo online for free (GitHub Pages, Netlify, Cloudflare Pages).

**[docs/FEATURES.md](docs/FEATURES.md)** lists every feature with the exact call in Rust, Python and JavaScript.

**[docs/GUIDE.md](docs/GUIDE.md)** is the complete guide: concepts, installation, the Rust / Python /
JavaScript APIs, filters, every configuration option, tuning, durability, deploying to a Raspberry Pi
or phone, benchmarking, and troubleshooting.

## Project layout

```
crates/quanta/          core library (Rust)
  src/distance.rs         metrics + SIMD kernels (AVX2, NEON, WASM SIMD128, scalar)
  src/hnsw.rs             HNSW graph
  src/pq.rs               product quantization (k-means++, ADC tables)
  src/filter.rs           metadata filter language
  src/storage/            file format, write-ahead log, memory-mapped vectors
  src/database.rs         the Database API
  src/embed.rs            built-in hashing text embedder
  examples/               quickstart, bench
  tests/                  integration + property-based tests
crates/quanta-wasm/     WebAssembly bindings (+ Node tests)
crates/quanta-python/   Python bindings (PyO3 + NumPy, + pytest suite)
crates/quanta-server/   Quanta Cloud server (API, sync, console API, auth, backups)
packages/sdk-js/        JavaScript SDK (offline sync, IndexedDB/file storage)
apps/console/           Console web app (React)
apps/website/           Product website, Quanta Studio, help center and documentation (static, GitHub Pages; see its README)
deploy/                 Docker Compose, Caddy and configuration templates
Dockerfile              Quanta Cloud image (server + console)
web/                    engine lab (browser demo of the engine)
scripts/                build, serve, test-all, end-to-end browser test
docs/                   guide, screenshots, benchmark results
```

## Building and testing

```bash
cargo test --release                 # core library: unit, integration, property and doc tests
./scripts/test-all.sh                # engine: Rust, clippy, WebAssembly, Python, browser
cargo test -p quanta-server          # server: unit and end-to-end API tests

# JavaScript parts need the server and WebAssembly builds first:
./scripts/build-wasm.sh && cargo build -p quanta-server
(cd packages/sdk-js && npm ci && npm test)                              # SDK, static bundles, widget, real browser
(cd apps/console && npm ci && npm run build && npm run test:e2e)        # console end to end
(cd apps/website && npm ci && npm test)                                 # website, Studio end to end, links, live demo
```

The browser tests use Playwright (`npm install -g playwright && npx playwright install chromium`).

## Status and limitations

Quanta 0.1 is a complete, tested v1. Things to know:

* **One writer at a time.** A database file is locked by the process that opens it. Reads are
  thread-safe (`&self`); wrap the database in a `RwLock` to share it between threads (the Python
  binding does this for you).
* **Inserts are single-threaded** (~2,500–4,000 per second at 128 dims on one core). Batch search is parallel.
* **Deletes are tombstones** until `compact()` rebuilds the index.
* **The built-in text embedder is lexical** (shared words and word parts). It exists for offline demos.
  For semantic search, insert vectors from a neural embedding model.
* **Not yet published** to crates.io, PyPI or npm; build from source as described in the guide.
* **Quanta Cloud roadmap:** native iOS/Android/Flutter/React Native SDKs with offline sync (today the
  JavaScript SDK covers web apps, PWAs, Capacitor, Ionic and Electron; native apps use the REST API, which
  needs a connection), team members per project, and paid plans with billing.
  The Python distribution name is `quanta-vectordb`; check name availability before publishing.
* The CI workflow tests Linux (x86 and ARM64), macOS and Windows. Local development used Linux x86-64;
  the ARM build was compile-checked locally and runs on real ARM hardware in CI.

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.



#**Made by [Vijendra Mane](https://github.com/vijendramane)**
