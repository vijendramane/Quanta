# Quanta features and how to use them

Every feature below is available in all three languages unless marked otherwise. Full explanations are
in [GUIDE.md](GUIDE.md); installation and free deployment in [RUN_AND_DEPLOY.md](RUN_AND_DEPLOY.md).

Shorthand used below: **R** = Rust (`db: quanta::Database`), **Py** = Python (`db = quanta.Database(...)`),
**JS** = JavaScript / WebAssembly (`db = new Quanta(...)`).

## 1. Creating and opening a database

| feature | how |
|---|---|
| In-memory database | R `Database::in_memory(Config::new(384, Metric::Cosine))` · Py `quanta.Database(dim=384)` · JS `new Quanta({ dim: 384 })` |
| File-backed database (created if missing, reopened if present) | R `Database::open("data.qdb", Some(config))` · Py `quanta.Database("data.qdb", dim=384)` · JS — (browser: see §6) |
| Reopen with stored settings | R `Database::open("data.qdb", None)` · Py `quanta.Database("data.qdb")` |
| Read a file's settings without opening it | R `Database::stored_config("data.qdb")` |
| Choose the distance metric | `metric`: `"cosine"` (default), `"dot"`, `"l2"` |
| Tune the index | `hnsw.m`, `hnsw.ef_construction`, `hnsw.ef_search` · Py keywords `m=`, `ef_construction=`, `ef_search=` |
| Automatic close | Py `with quanta.Database(...) as db:` · R `db.close()` or drop · JS `db.free()` |

## 2. Writing data

| feature | how |
|---|---|
| Add or replace a record | R `db.upsert("id", &vec, Some(json!({...})))` · Py `db.upsert("id", vec, {...})` · JS `db.upsert("id", float32Array, {...})` |
| Add only if new (error on duplicate) | `insert(...)` — raises `DuplicateIdError` (Py) / `Error::DuplicateId` (R) / throws (JS) |
| Add many at once | Py `db.upsert_batch(ids, matrix, metadatas)` · JS `db.upsertBatch(ids, flatFloat32Array, metadatas)` |
| Delete | `db.delete("id")` → `true` if it existed |
| Vectors accepted | R `&[f32]` · Py lists, any NumPy float array (1-D, or 2-D for batches) · JS `Float32Array` or arrays |
| Input validation | wrong dimension, NaN/infinity, all-zero vector with cosine, empty or over-long id, non-object metadata and unknown config keys are rejected with a clear error |

## 3. Searching

| feature | how |
|---|---|
| Top-k nearest neighbours | R `db.search(&q, &SearchOptions::new(10))` · Py `db.search(q, k=10)` · JS `db.search(q, 10)` |
| Result fields | `id`, `distance` (smaller = closer; cosine similarity = `1 - distance`), `metadata` |
| Metadata filter | R `.filter(Filter::parse(&json!({...}))?)` · Py `filter={...}` · JS `{ filter: {...} }` |
| Accuracy / speed per query | R `.ef(256)` · Py `ef=256` · JS `{ ef: 256 }` |
| Exhaustive (exact) search | R `.exact(true)` · Py `exact=True` · JS `{ exact: true }` |
| Leave metadata out of results | R `.include_metadata(false)` · Py `include_metadata=False` · JS `{ includeMetadata: false }` |
| Many queries in parallel | R `db.search_batch(&flat_queries, &opts)` · Py `db.search_batch(matrix, k=10)` (releases the GIL) |
| Safe concurrent searching | R `&self` methods from many threads · Py many threads at once |

**Filter operators:** `$eq $ne $gt $gte $lt $lte $in $nin $exists $and $or $not`, implicit AND,
dotted paths (`"author.name"`), arrays match if any element matches. Example:
`{"category": "news", "year": {"$gte": 2020}, "$or": [{"lang": "en"}, {"lang": "de"}]}`.

## 4. Reading records

| feature | how |
|---|---|
| Get one record | `db.get("id")` → id, vector, metadata (or `None` / `undefined`) · Py `db["id"]` raises `KeyError` |
| Exists? | R `db.contains("id")` · Py `"id" in db` · JS `db.contains("id")` |
| Count | R `db.len()` · Py `len(db)` · JS `db.size` |
| All ids | `db.ids()` |
| Statistics (count, deleted, memory, compression) | `db.stats()` |
| Current configuration | R `db.config()` · Py `db.config` · JS `db.config()` |

## 5. Compression (product quantization)

| feature | how |
|---|---|
| On by default, trains itself at 5,000 records | `pq.train_after` (Py `pq_train_after=`) |
| Train now | R `db.train_pq()` · Py `db.train_pq()` · JS `db.trainPq()` |
| Choose compression | `pq.subspaces` = `dim/2` (8×, default), `dim/4` (16×), `dim/8` (32×) · Py `pq_subspaces=` |
| Turn off | `pq.enabled = false` · Py `pq=False` |
| Check | R `db.is_pq_trained()` · Py `db.pq_trained` · `stats()` shows bytes per vector and ratio |

## 6. Storage and durability

| feature | how |
|---|---|
| Crash-safe write-ahead log | automatic for file-backed databases |
| Make writes power-loss safe | `db.flush()`, or `storage.sync_every_write = true` (Py `sync_every_write=True`) |
| Snapshot now | `db.checkpoint()` (also automatic, and on close) |
| Reclaim space after deletes | `db.compact()` |
| Memory-mapped vectors | automatic (`storage.mmap`) |
| Corruption detection | checksums on every section and log record → `CorruptedError` |
| Single writer lock | a second open → `LockedError` |
| Serialise to bytes / load from bytes | R `to_bytes()` / `Database::from_bytes()` · Py `db.to_bytes()` / `quanta.Database.from_bytes()` · JS `db.toBytes()` / `Quanta.fromBytes()` |
| Same file everywhere | a `.qdb` written by Rust, Python or the browser opens in any of the others |
| Browser persistence | save `toBytes()` in IndexedDB, as the demo's Storage tab does |

## 7. Extras

| feature | how |
|---|---|
| Built-in text embedder (lexical, offline) | R `HashEmbedder::new(512).embed(text)` · Py `quanta.embed_text(text, 512)` · JS `embedText(text, 512)` |
| Which SIMD kernel is running | Py `quanta.simd_kernel()` · JS `simdKernel()` |
| Version | Py `quanta.__version__` · JS `version()` |
| Benchmark tool | `cargo run --release --example bench -- --n 100000 --dim 128` (also reads `.fvecs`) |
| Browser demo | `./scripts/serve.sh` → search, filters, benchmark, storage tabs |

## 8. Where it runs

Linux, macOS, Windows (x86-64 and ARM64; tested in CI), Raspberry Pi and other ARM boards (NEON),
any modern browser (WebAssembly SIMD), Node.js, Python 3.9+.
