"""End-to-end Python example: build, persist, reopen, filter and benchmark.

    pip install quanta-vectordb   (or: cd crates/quanta-python && maturin develop --release)
    python examples/python_demo.py
"""

import os
import tempfile
import time

import numpy as np

import quanta

rng = np.random.default_rng(42)
dim, n = 128, 50_000
centers = rng.normal(size=(100, dim))
labels = rng.integers(0, 100, size=n)
vectors = (centers[labels] + rng.normal(scale=0.3, size=(n, dim))).astype(np.float32)
metadata = [{"cluster": int(c), "year": 2015 + int(c) % 10} for c in labels]

path = os.path.join(tempfile.mkdtemp(), "demo.qdb")
print(f"quanta {quanta.__version__}  (SIMD kernel: {quanta.simd_kernel()})")

# 1. Create a file-backed database and bulk insert.
t = time.perf_counter()
with quanta.Database(path, dim=dim, metric="l2") as db:
    db.upsert_batch([f"v{i}" for i in range(n)], vectors, metadata)
    print(f"inserted {len(db):,} vectors in {time.perf_counter() - t:.1f}s; PQ trained: {db.pq_trained}")
print(f"file size: {os.path.getsize(path) / 2**20:.1f} MiB  ->  {path}")

# 2. Reopen (vectors are memory-mapped, not loaded into RAM).
db = quanta.Database(path)
s = db.stats()
print(f"reopened: {s['count']:,} records, {s['pq_code_bytes']} B/vector codes "
      f"({s['compression_ratio']:.0f}x smaller), graph {s['graph_bytes'] / 2**20:.1f} MiB in RAM, "
      f"{s['vector_mapped_bytes'] / 2**20:.1f} MiB of vectors memory-mapped")

# 3. Recall and latency against exact search.
queries = (centers[rng.integers(0, 100, size=200)] + rng.normal(scale=0.3, size=(200, dim))).astype(np.float32)
truth = db.search_batch(queries, k=10, exact=True, include_metadata=False)
for ef in (32, 128, 256):
    t = time.perf_counter()
    got = [db.search(q, k=10, ef=ef, include_metadata=False) for q in queries]
    ms = (time.perf_counter() - t) / len(queries) * 1e3
    recall = np.mean([len({h.id for h in g} & {h.id for h in tr}) / 10 for g, tr in zip(got, truth)])
    print(f"ef={ef:<4} recall@10={recall:.3f}  latency={ms:.3f} ms/query")

# 4. Filtered search.
hits = db.search(queries[0], k=3, filter={"year": {"$gte": 2020}, "cluster": {"$nin": [1, 2]}})
for h in hits:
    print(f"  {h.id:<8} distance={h.distance:.3f}  {h.metadata}")
db.close()
