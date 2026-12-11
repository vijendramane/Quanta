# Quanta guide

This guide covers everything needed to build, use, tune and deploy Quanta.

1. [Concepts](#1-concepts)
2. [Installation](#2-installation)
3. [Rust API](#3-rust-api)
4. [Python API](#4-python-api)
5. [JavaScript / WebAssembly API](#5-javascript--webassembly-api)
6. [Metadata and filters](#6-metadata-and-filters)
7. [Configuration reference](#7-configuration-reference)
8. [Tuning recall, speed and memory](#8-tuning-recall-speed-and-memory)
9. [Storage, durability and crash recovery](#9-storage-durability-and-crash-recovery)
10. [Running on edge devices](#10-running-on-edge-devices)
11. [The browser demo](#11-the-browser-demo)
12. [Benchmarking](#12-benchmarking)
13. [Testing](#13-testing)
14. [Troubleshooting](#14-troubleshooting)
15. [How it works internally](#15-how-it-works-internally)

---

## 1. Concepts

**Embedding / vector.** A list of numbers (for example 384 `f32` values) that represents a piece of
content. Models such as sentence transformers, CLIP or OpenAI/Cohere embedding APIs produce vectors where
similar content gets nearby vectors. Quanta stores and searches vectors; it does not require any
particular model.

**Nearest-neighbour search.** Given a query vector, return the *k* stored vectors closest to it.
Comparing against every vector (exact search) is accurate but slow for large collections. Quanta uses
an **approximate** index (HNSW) that typically finds 99%+ of the true neighbours while looking at a tiny
fraction of the data. The fraction found is called **recall**.

**Metric.** How "close" is measured:

| metric | distance reported | use when |
|---|---|---|
| `cosine` (default) | `1 − cos(a, b)`, from 0 (same direction) to 2 | text/image embeddings (most models) |
| `dot` | `−(a · b)` (more negative = closer) | models trained for inner product, recommendation scores |
| `l2` | Euclidean distance `‖a − b‖` | geometric data, image descriptors (SIFT) |

For `cosine`, vectors are normalised to unit length when inserted, so `get()` returns the normalised
vector. Similarity = `1 − distance`.

**Record.** An `id` (any non-empty string up to 4 KiB), a vector, and optional **metadata** (a JSON
object) that can be used to filter searches.

**Product quantization (PQ).** A compression scheme: each vector is split into small chunks and every
chunk is replaced by the 1-byte id of its nearest "centroid". Quanta searches the graph using these
compact codes and then **re-ranks** the best candidates with the exact vectors, so you get most of the
memory savings with almost no loss in recall.

---

## 2. Installation

Quanta is built from source (it is not yet published to crates.io, PyPI or npm).

### Prerequisites

* Rust 1.89 or newer: <https://rustup.rs>
* For the Python package: Python 3.9+ and `pip install maturin`
* For WebAssembly: `rustup target add wasm32-unknown-unknown` and
  `cargo install wasm-bindgen-cli --version 0.2.130` (the version must match `crates/quanta-wasm/Cargo.toml`)

### Rust

Add the crate as a path or git dependency:

```toml
[dependencies]
quanta = { git = "https://github.com/vijendramane/Quanta" }
serde_json = "1"
```

Features (both on by default):

| feature | what it does |
|---|---|
| `mmap` | memory-map vectors from the database file instead of loading them into RAM |
| `parallel` | use all CPU cores for PQ training and `search_batch` (rayon) |

Use `default-features = false` for minimal builds (this is what the WebAssembly build does).

### Python

```bash
git clone https://github.com/vijendramane/Quanta && cd Quanta/crates/quanta-python
python -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install maturin numpy
maturin develop --release        # builds and installs `quanta` into the virtualenv
python -c "import quanta; print(quanta.__version__, quanta.simd_kernel())"
```

To produce a wheel you can copy to other machines: `maturin build --release` (the wheel lands in
`target/wheels/`). Wheels use the stable ABI, so one wheel works on Python 3.9 and newer for that OS
and CPU architecture.

### WebAssembly

```bash
./scripts/build-wasm.sh
```

This produces `web/pkg/` (ES module for browsers) and `target/pkg-node/` (CommonJS for Node.js). The
build enables WebAssembly SIMD, supported by Chrome 91+, Firefox 89+, Safari 16.4+ and Node 16+.

---

## 3. Rust API

```rust
use quanta::{Config, Database, Filter, Metric, SearchOptions};
use serde_json::json;

fn main() -> quanta::Result<()> {
    // Create (or reopen) a file-backed database.
    let mut config = Config::new(384, Metric::Cosine);
    config.hnsw.ef_search = 128;                  // optional tuning, see section 7
    let mut db = Database::open("vectors.qdb", Some(config))?;

    // Write.
    db.upsert("doc-1", &vec![0.1; 384], Some(json!({"lang": "en", "year": 2024})))?;
    db.insert("doc-2", &vec![0.2; 384], None)?;  // insert() fails if the id exists
    db.delete("doc-2")?;                         // returns Ok(false) if it did not exist

    // Read.
    let record = db.get("doc-1");                // Option<Record { id, vector, metadata }>
    println!("{} records, contains doc-1: {}", db.len(), db.contains("doc-1"));

    // Search.
    let query = vec![0.1; 384];
    let hits = db.search(&query, &SearchOptions::new(10))?;
    let filtered = db.search(
        &query,
        &SearchOptions::new(10)
            .filter(Filter::parse(&json!({"lang": "en", "year": {"$gte": 2020}}))?)
            .ef(256),                             // more accurate, a bit slower
    )?;
    for h in &filtered {
        println!("{} similarity={:.3} {:?}", h.id, 1.0 - h.distance, h.metadata);
    }

    // Many queries at once (parallel): a flat row-major slice of n * dim floats.
    let results = db.search_batch(&[query.clone(), query].concat(), &SearchOptions::new(5))?;

    // Maintenance.
    db.flush()?;        // fsync the write-ahead log (durable against power loss)
    db.checkpoint()?;   // write a new snapshot, empty the log, memory-map the vectors
    db.compact()?;      // physically remove deleted records, rebuild the index
    println!("{:?}", db.stats());
    db.close()          // checkpoint + release the file lock
}
```

Other entry points:

| call | purpose |
|---|---|
| `Database::in_memory(config)` | a database that only lives in RAM |
| `Database::open(path, None)` | open an existing file with its stored settings |
| `Database::stored_config(path)` | read a file's configuration without opening it |
| `db.to_bytes()` / `Database::from_bytes(&bytes)` | serialise to / load from the `.qdb` byte format |
| `db.train_pq()` | train compression now instead of waiting for `pq.train_after` records |
| `db.ids()` | ids of all live records in insertion order |
| `quanta::HashEmbedder::new(dim).embed(text)` | built-in lexical text embedder (see 6.3) |

All methods return `quanta::Result<T>`; `quanta::Error` distinguishes invalid input
(`InvalidVector`, `InvalidId`, `InvalidMetadata`, `InvalidFilter`, `InvalidConfig`), `DuplicateId`, `Corrupted`,
`UnsupportedVersion`, `ConfigMismatch`, `Locked` and `Io`.

**Threads.** `search`, `get` etc. take `&self` and are safe to call from many threads at once. Writes
take `&mut self`. To share a database, wrap it: `Arc<RwLock<Database>>`.

Run the bundled example: `cargo run --release --example quickstart`.

---

## 4. Python API

```python
import numpy as np
import quanta

# In memory:
db = quanta.Database(dim=384)                          # metric="cosine" by default

# File-backed: created when missing, reopened when present.
db = quanta.Database("vectors.qdb", dim=384, metric="cosine",
                     ef_search=128, pq_train_after=5000)

db.upsert("doc-1", np.random.rand(384).astype(np.float32), {"lang": "en", "year": 2024})
db.insert("doc-2", [0.1] * 384)                         # lists and float64 arrays work too
db.upsert_batch(["a", "b"], np.random.rand(2, 384), [{"lang": "de"}, None])

hits = db.search(np.random.rand(384), k=5, filter={"lang": {"$in": ["en", "de"]}})
for h in hits:                                          # SearchResult objects
    print(h.id, h.distance, h.metadata)

all_hits = db.search_batch(np.random.rand(100, 384), k=5)   # parallel, releases the GIL

db.get("doc-1")        # {"id": ..., "vector": np.ndarray, "metadata": {...}} or None
db["doc-1"]            # same, but raises KeyError when missing
"doc-1" in db, len(db), db.ids(), db.stats(), db.config, db.dim, db.path, db.pq_trained
db.delete("doc-1")     # True / False

db.flush(); db.checkpoint(); db.compact(); db.close()

with quanta.Database("vectors.qdb") as db:              # closes (and checkpoints) on exit
    ...

blob = db.to_bytes()                                    # identical to a .qdb file
copy = quanta.Database.from_bytes(blob)

vec = quanta.embed_text("some text", dim=512)           # built-in lexical embedder
```

Keyword options for `Database(...)` (see section 7 for meanings and defaults): `m`, `ef_construction`,
`ef_search`, `pq`, `pq_subspaces`, `pq_centroids`, `pq_train_after`, `pq_sample_size`,
`pq_iterations`, `exact_threshold`, `rerank_factor`, `sync_every_write`, `checkpoint_bytes`, `mmap`,
`verify_checksums`, `seed`. You can also pass the full JSON-style config as `config={...}`.

Exceptions: `ValueError` (invalid input or config), `TypeError` (wrong argument types),
`quanta.DuplicateIdError`, `quanta.LockedError`, `quanta.CorruptedError`, `OSError` (I/O), all Quanta
specific ones derive from `quanta.QuantaError`.

When opening an existing file, `dim` and `metric` are optional; if given they must match. Tuning
options you pass (for example `ef_search=300`) override the stored ones for that session.

`examples/python_demo.py` shows a complete workflow with recall measurement.

![Python demo](screenshots/08-python.png)

---

## 5. JavaScript / WebAssembly API

```js
import init, { Quanta, embedText, simdKernel, version } from "./pkg/quanta_wasm.js";
await init();                                   // loads quanta_wasm_bg.wasm

const db = new Quanta({ dim: 384, metric: "cosine", hnsw: { ef_search: 128 } });

db.upsert("doc-1", new Float32Array(384).fill(0.1), { lang: "en", year: 2024 });
db.insert("doc-2", new Float32Array(384).fill(0.2));        // throws if the id exists
db.upsertBatch(["a", "b"], flatFloat32Array /* 2 * 384 */, [{ lang: "de" }, null]);

const hits = db.search(query, 5, {
  filter: { year: { $gte: 2020 } },   // optional
  ef: 256,                             // optional
  exact: false,                        // optional: exhaustive search
  includeMetadata: true,               // optional
});
// -> [{ id, distance, metadata }, ...]

db.get("doc-1");          // { id, vector, metadata } or undefined
db.contains("doc-1"); db.size; db.dim; db.ids(); db.stats(); db.config();
db.delete("doc-1"); db.trainPq(); db.compact();

const bytes = db.toBytes();            // Uint8Array in .qdb format
const copy = Quanta.fromBytes(bytes);  // also opens files written by Rust or Python
db.free();                             // release WebAssembly memory when done
```

The config object uses the same snake_case keys as the Rust/Python JSON config (section 7); unknown
keys are rejected with an error so typos never pass silently. Errors are thrown as JavaScript `Error`s.

**Persisting in the browser.** A WebAssembly database lives in memory. Save `db.toBytes()` to IndexedDB
(the demo's `web/app.js` has a ~20-line helper), offer it as a download, or upload it to your server;
restore with `Quanta.fromBytes()`.

**Node.js.** Use the CommonJS build: `const { Quanta } = require("./target/pkg-node/quanta_wasm.js")`.

---

## 6. Metadata and filters

### 6.1 Metadata

Metadata is an optional JSON object per record: strings, numbers, booleans, null, arrays and nested
objects are all allowed. It is returned with search results and can be filtered on.

### 6.2 Filter language

Filters are JSON objects in a MongoDB-like syntax:

| filter | matches records where |
|---|---|
| `{"category": "docs"}` | `category` equals `"docs"` (or is an array containing it) |
| `{"year": {"$gte": 2020, "$lt": 2025}}` | `2020 ≤ year < 2025` |
| `{"lang": {"$in": ["en", "de"]}}` | `lang` is one of the values |
| `{"lang": {"$nin": ["fr"]}}` | `lang` is none of the values (or missing) |
| `{"status": {"$ne": "draft"}}` | `status` is not `"draft"` (or missing) |
| `{"image": {"$exists": true}}` | the field is present and not null |
| `{"author.name": "Ada"}` | nested field via dotted path |
| `{"a": 1, "b": 2}` | both conditions (implicit AND) |
| `{"$or": [{"a": 1}, {"b": 2}]}` | either condition |
| `{"$and": [...]}`, `{"$not": {...}}` | explicit AND, negation |

Rules: comparisons (`$gt $gte $lt $lte`) work on numbers or strings (lexicographic) and never match
values of a different type; `1` equals `1.0`; an array field matches if any element matches; unknown
operators are an error rather than being ignored.

### 6.3 How filtering interacts with the index

Quanta first counts how many records match. If at most `search.exact_threshold` (default 2,048) match,
it compares the query against just those records exactly — fast and perfectly accurate. Otherwise it
walks the HNSW graph and only *collects* matching records while still traversing through
non-matching ones, so you always get `k` results when at least `k` records match.

### 6.4 The built-in text embedder

`HashEmbedder` / `embedText` / `quanta.embed_text` turn text into a vector with zero downloads by
hashing words, word pairs and character trigrams (stop-words removed, light stemming). It captures
**lexical** similarity — shared words, word forms and typos — not meaning ("car" will not match
"automobile"). It powers the offline demo. For semantic search, compute embeddings with a model (for
example `sentence-transformers` in Python or `transformers.js` in the browser) and insert those.

---

## 7. Configuration reference

Configs are JSON objects; only `dim` is required. Rust: `Config::new(dim, metric)` then edit fields, or
`Config::from_json(text)`. Python: keyword arguments. JavaScript: the constructor object.

```json
{
  "dim": 384,
  "metric": "cosine",
  "hnsw":    { "m": 16, "ef_construction": 200, "ef_search": 128 },
  "pq":      { "enabled": true, "subspaces": null, "centroids": 256,
               "train_after": 5000, "sample_size": 10000, "iterations": 20 },
  "search":  { "exact_threshold": 2048, "rerank_factor": 8 },
  "storage": { "sync_every_write": false, "checkpoint_bytes": 67108864,
               "mmap": true, "verify_checksums": true },
  "seed": 89400366511169
}
```

| key | default | meaning |
|---|---|---|
| `dim` | — | vector length, 1–65,536. Fixed once created. |
| `metric` | `cosine` | `cosine`, `dot` or `l2`. Fixed once created. |
| `hnsw.m` | 16 | links per node (layer 0 uses 2m). Higher: better recall, more memory, slower inserts. |
| `hnsw.ef_construction` | 200 | candidate list while inserting. Higher: better graph, slower inserts. |
| `hnsw.ef_search` | 128 | default candidate list while searching. Higher: better recall, slower search. Can be overridden per query. |
| `pq.enabled` | true | compress vectors with product quantization once enough records exist. |
| `pq.subspaces` | auto (`dim/2`) | bytes per compressed vector; must divide `dim`. `dim/2` = 8× smaller, `dim/4` = 16×, `dim/8` = 32×. |
| `pq.centroids` | 256 | centroids per sub-space (2–256). |
| `pq.train_after` | 5,000 | train compression automatically at this many records. |
| `pq.sample_size` | 10,000 | records sampled for training. |
| `pq.iterations` | 20 | k-means iterations. |
| `search.exact_threshold` | 2,048 | collections or filtered subsets this small are searched exactly. |
| `search.rerank_factor` | 8 | with PQ, re-rank at least `k × rerank_factor` candidates (and at least `ef`) with full vectors. 0 disables re-ranking. |
| `storage.sync_every_write` | false | fsync after each write (power-loss safe per write, slower). |
| `storage.checkpoint_bytes` | 64 MiB | write a snapshot automatically when the log exceeds this size. |
| `storage.mmap` | true | memory-map vectors from the file instead of reading them into RAM. |
| `storage.verify_checksums` | true | verify the vector section's checksum on open. |
| `seed` | fixed | seed for all randomness; same data + same seed = identical index. |

When reopening a file, `search`, `storage` and `hnsw.ef_search` from a config you pass take effect;
structural settings (`dim`, `metric`, `m`, PQ layout) come from the file.

---

## 8. Tuning recall, speed and memory

**Start with the defaults**, measure on your data (`bench` accepts `.fvecs` files, or compute recall
like `examples/python_demo.py`), then adjust:

| goal | change |
|---|---|
| higher recall | raise `ef` per query or `hnsw.ef_search` (64 → 128 → 256); then `hnsw.m` (16 → 32) |
| faster queries | lower `ef_search`; disable PQ if RAM allows (exact vectors are faster to compare than PQ codes) |
| less RAM | keep PQ on; use `pq.subspaces = dim/4` (16×) or `dim/8` (32×) and raise `ef`/`rerank_factor` to compensate; lower `hnsw.m` to 8–12 |
| faster inserts | lower `ef_construction` (200 → 100) at a small recall cost |
| tiny collections | nothing: below `exact_threshold` search is exact anyway |

**Memory estimate** for `n` vectors of dimension `d` (defaults, PQ trained):

* graph: ≈ `n × (2m + 1) × 4` bytes = 132 bytes per vector at `m = 16`
* PQ codes: `n × d / 2` bytes (8×) — e.g. 192 bytes for `d = 384`
* full vectors: `n × d × 4` bytes, **on disk** (memory-mapped; the OS caches what queries touch)
* metadata: its JSON size, in RAM

Example: 1 million 384-dim vectors ≈ 132 MB graph + 192 MB codes in RAM, 1.5 GB of vectors on disk.
Without PQ the 1.5 GB of vectors would be needed in RAM for fast search.

**What re-ranking means for recall.** The graph is walked using compressed distances; the best
`max(ef, k × rerank_factor)` candidates are then re-scored with exact vectors. Measured on 100k
128-dim vectors: 8× compression gives recall 0.997 at `ef = 128`; 16× gives 0.77 at `ef = 128` and
0.91 at `ef = 256`. More compression needs a larger `ef`.

---

## 9. Storage, durability and crash recovery

A file-backed database consists of:

| file | purpose |
|---|---|
| `name.qdb` | snapshot: header, all vectors (memory-mappable), graph, PQ codebooks and codes, ids, metadata |
| `name.qdb.wal` | write-ahead log: every change since the last snapshot |
| `name.qdb.tmp` | appears briefly while a snapshot is written |

**Write path.** Each `upsert`/`delete` is appended to the log (with a CRC-32 checksum) *before* it is
applied in memory. If the process crashes, reopening replays the log. A record torn by a crash
mid-write fails its checksum and is discarded; everything before it is kept.

**Durability levels.**

* Default: a write survives a process crash as soon as the call returns. Call `flush()` to make all
  writes so far survive a power loss or OS crash.
* `storage.sync_every_write = true`: every write is fsynced before the call returns (slower).

**Checkpoints.** `checkpoint()` writes a complete new snapshot to `name.qdb.tmp`, fsyncs it, atomically
renames it over `name.qdb`, then empties the log. A crash at any point leaves either the old or the new
snapshot plus a log that replays correctly (each log record has a sequence number; records already in
the snapshot are skipped). Checkpoints happen automatically when the log exceeds
`storage.checkpoint_bytes`, and on `close()`.

**Locking.** Opening takes an exclusive lock on the log file. A second `open` of the same database — in
the same or another process — fails with `Locked` until the first handle is closed or dropped.

**Integrity.** The header, vector section, state section and every log record carry checksums. A
damaged or foreign file is rejected with `Corrupted` instead of returning garbage.

**Deletes and compaction.** Deleting marks a record as removed; it stops appearing in results
immediately but still occupies space and graph slots. `compact()` rewrites the database without deleted
records and rebuilds the graph. Compact after deleting a large share (say over 20%) of the records.

**Portability.** The format is little-endian and identical on every platform: a file written on a
laptop opens on a Raspberry Pi, in Python, or in the browser (`fromBytes`).

**Do not** edit `.qdb` files while they are open, or copy one while a writer is active (copy after
`close()`/`checkpoint()`, together with its `.wal` if present).

---

## 10. Running on edge devices

### Raspberry Pi and other ARM Linux boards

64-bit Raspberry Pi OS (aarch64) uses the NEON kernels automatically. Build directly on the Pi:

```bash
curl https://sh.rustup.rs -sSf | sh
git clone https://github.com/vijendramane/Quanta && cd Quanta
cargo build --release && cargo run --release --example bench -- --n 20000 --dim 128
```

Or cross-compile from a PC:

```bash
rustup target add aarch64-unknown-linux-gnu
sudo apt install gcc-aarch64-linux-gnu
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
  cargo build --release --target aarch64-unknown-linux-gnu --example bench
```

32-bit OSes (armv7) work with the portable scalar kernels. The Python package builds on the Pi with
`maturin develop --release` as in section 2.

Tips for small devices: keep PQ enabled, store the database on fast storage (memory-mapping benefits
from an SSD or a good SD card), and call `checkpoint()` after bulk loads so vectors move out of RAM
onto the memory-mapped file.

### Phones

* **In an app's WebView or React Native WebView:** use the WebAssembly build exactly as in a browser.
* **Native Android/iOS:** Quanta is a plain Rust crate, so it can be compiled into a mobile library with
  standard Rust mobile tooling (`cargo-ndk` for Android, a `staticlib` + Xcode for iOS, or UniFFI to
  generate Kotlin/Swift bindings). A ready-made C/Kotlin/Swift API is not part of v0.1.

### Browsers

Ship `web/pkg/` with your site. The `.wasm` file is ~0.5 MB (≈ 200 KB gzip). Everything runs on the
user's device; persist with IndexedDB as shown in section 5.

---

## 11. The browser demo

```bash
./scripts/build-wasm.sh
./scripts/serve.sh            # http://localhost:8765
```

(Browsers refuse to load WebAssembly from `file://` URLs, hence the small web server.)

* **Search tab** — load the 60-document sample or your own file (JSON array, JSONL, CSV with a `text`
  column, or TXT with one document per line; other fields become filterable metadata), then search with
  the category/year filter builder or any JSON filter.
* **Benchmark tab** — generates clustered vectors and measures build speed, recall against exact
  search, latency and memory on your device, with or without PQ.
* **Storage tab** — save to / load from IndexedDB, download a `.qdb` file, open a `.qdb` file from
  Rust or Python, compact, and inspect statistics.

---

## 12. Benchmarking

```bash
cargo run --release --example bench -- --n 100000 --dim 128 --queries 500
cargo run --release --example bench -- --metric cosine --dim 384 --ef 32,64,128 --json results.json
cargo run --release --example bench -- --pq-subspaces 32 --dim 128       # 16x compression
```

With real data in `.fvecs` format (for example SIFT1M from the ANN benchmarks):

```bash
cargo run --release --example bench -- \
  --base sift/sift_base.fvecs --query sift/sift_query.fvecs --n 1000000 --queries 1000
```

The tool builds the index with and without PQ, computes exact ground truth, and prints recall@k,
queries per second, median latency, build time and the RAM used on the search path.

![Tests](screenshots/06-tests.png)

---

## 13. Testing

| suite | command | covers |
|---|---|---|
| Rust unit + integration + property + doc tests | `cargo test --release` | kernels vs reference, k-means, PQ error, HNSW recall, filters, WAL torn writes, checkpoints, locking, compaction, file/bytes round trips, random operation sequences vs a model |
| Rust without default features | `cargo test --release --no-default-features` | the configuration used by WebAssembly |
| WebAssembly (Node) | `node --test crates/quanta-wasm/tests/wasm.test.mjs` | JS API, errors, SIMD128, recall, byte format, native-file compatibility |
| Python | `cd crates/quanta-python && maturin develop --release && pytest` | Python API, numpy inputs, persistence, locking, corruption, threads |
| Browser end-to-end | `node scripts/e2e-web.mjs` (with the demo served) | the demo in Chromium: search, filters, benchmark, IndexedDB, opening native files, mobile layout |
| Real-world scenarios | `python scripts/scenarios.py WORKDIR` (with `quanta` installed) | kill -9 during writes, cross-process locking, corruption, accuracy vs NumPy brute force for every metric with and without PQ and filters, every filter operator, update/delete/compact/reopen, bad input, concurrent threads |
| Everything | `./scripts/test-all.sh` | all of the above |

The GitHub Actions workflow (`.github/workflows/ci.yml`) runs these on Linux x86-64, Linux ARM64,
macOS and Windows, and Python 3.10 and 3.13 (the wheel itself targets Python 3.9+).

---

## 14. Troubleshooting

| symptom | cause and fix |
|---|---|
| `database is locked` / `LockedError` | another handle or process has it open. Close it first; in Python use `with` or `close()`. |
| `configuration mismatch` | you passed a `dim`/`metric` that differs from the existing file. Omit them or use another path. |
| `... does not exist; a config is required` | pass `dim` (Python) or `Some(config)` (Rust) to create a new database. |
| `invalid vector: cannot use an all-zero vector with the cosine metric` | cosine needs a direction; use `l2`/`dot` or fix the embedding. |
| `unknown field ...` | typo in a config key; keys are snake_case in every language (`train_after`, not `trainAfter`). |
| Recall lower than expected | raise `ef`; check queries come from the same model as the stored vectors; with heavy compression raise `rerank_factor`. |
| Browser demo shows "failed to load WebAssembly" | serve over HTTP (`./scripts/serve.sh`), and run `./scripts/build-wasm.sh` first. |
| `wasm-bindgen` version mismatch error | install the CLI version listed in `crates/quanta-wasm/Cargo.toml`. |
| `CorruptedError` on open | the file was damaged or is not a Quanta file. The checksums prevent silently wrong results; restore from a copy. |

---

## 15. How it works internally

```
            upsert / delete                          search(query, k, filter)
                  │                                            │
                  ▼                                            ▼
   ┌──────────────────────────┐            ┌─────────────────────────────────────┐
   │ write-ahead log (.wal)   │            │ few filter matches? ──yes──► exact  │
   │ CRC-checked records      │            │        │no                  scan    │
   └────────────┬─────────────┘            │        ▼                            │
                ▼                          │ HNSW greedy descent (upper layers)  │
   ┌──────────────────────────┐            │ best-first search on layer 0 using  │
   │ in-memory index          │◄───────────┤ PQ distance tables (ADC)           │
   │  • HNSW graph            │            │        ▼                            │
   │  • PQ codes (8x smaller) │            │ re-rank candidates with exact       │
   │  • ids, metadata         │            │ vectors (memory-mapped) → top k     │
   └────────────┬─────────────┘            └─────────────────────────────────────┘
                ▼ checkpoint()
   ┌──────────────────────────┐
   │ snapshot (.qdb)          │  header │ vectors (mmap, 64-byte aligned) │ state
   └──────────────────────────┘
```

* `distance.rs` — `dot` and `l2_squared` kernels with AVX2+FMA (runtime-detected), NEON, WASM
  SIMD128 and an unrolled scalar fallback; every kernel is tested against a reference for all lengths
  0–299 and for unaligned inputs.
* `hnsw.rs` — layered graph; layer 0 stored in one flat array; neighbour selection with the diversity
  heuristic; filtered search keeps traversing through rejected nodes; visited-sets pooled for speed.
* `pq.rs` — k-means++ initialisation and Lloyd iterations per sub-space (parallel), empty-cluster
  repair, per-query distance tables for asymmetric distance computation.
* `storage/` — snapshot format (documented in `format.rs`), write-ahead log with torn-tail recovery,
  vector store that serves rows from a memory map plus an in-RAM tail.
* `database.rs` — ties it together: validation, logging, replay, auto PQ training, exact/graph routing,
  re-ranking, checkpoints, compaction.
