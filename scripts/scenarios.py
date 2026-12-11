"""Real-world scenario tests for the Python package (crash recovery, locking, corruption,
accuracy against brute force, filters, lifecycle, bad input, threads).

    python scripts/scenarios.py WORKDIR      # needs `quanta` installed (maturin develop)
"""
import json, os, subprocess, sys, time
import numpy as np
import quanta

W = sys.argv[1]
os.makedirs(W, exist_ok=True)
results = []

def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + (f"  ({detail})" if detail else ""), flush=True)

rng = np.random.default_rng(7)

# 1. Hard crash (kill -9 / TerminateProcess) mid-writes: every acknowledged write must survive.
path = os.path.join(W, "crash.qdb")
child = f"""
import quanta, numpy as np, sys
db = quanta.Database({path!r}, dim=32, pq_train_after=300)
rng = np.random.default_rng(1)
i = 0
while True:
    db.upsert(f"id{{i}}", rng.random(32, dtype=np.float32), {{"i": i}})
    print(i, flush=True)
    i += 1
"""
p = subprocess.Popen([sys.executable, "-c", child], stdout=subprocess.PIPE, text=True)
acked = -1
t0 = time.time()
while time.time() - t0 < 3:
    line = p.stdout.readline()
    if line.strip():
        acked = int(line)
p.kill(); p.wait()
p.stdout.close()
db = quanta.Database(path)
missing = [i for i in range(acked + 1) if f"id{i}" not in db]
check("killed during writes: all acknowledged writes recovered", acked > 500 and not missing,
      f"{acked + 1} acknowledged, {len(db)} recovered, {len(missing)} missing, pq_trained={db.pq_trained}")
check("recovered metadata intact", db.get(f"id{acked}")["metadata"] == {"i": acked})
db.close()

# 2. Cross-process lock.
db = quanta.Database(path)
r = subprocess.run([sys.executable, "-c", f"import quanta\ntry:\n quanta.Database({path!r})\nexcept quanta.LockedError:\n print('locked')"],
                   capture_output=True, text=True)
check("second process is refused while open (LockedError)", r.stdout.strip() == "locked", r.stdout.strip() or r.stderr[-200:])
db.close()
r = subprocess.run([sys.executable, "-c", f"import quanta; print(len(quanta.Database({path!r})))"], capture_output=True, text=True)
check("second process can open after close", r.returncode == 0, r.stdout.strip())

# 3. Corruption detection.
cp = os.path.join(W, "corrupt.qdb")
data = bytearray(open(path, "rb").read())
data[len(data) // 2] ^= 0xFF
open(cp, "wb").write(bytes(data))
try:
    quanta.Database(cp); check("flipped byte detected (CorruptedError)", False, "opened silently")
except quanta.CorruptedError as e:
    check("flipped byte detected (CorruptedError)", True, str(e)[:60])
open(cp, "wb").write(b"not a database at all")
try:
    quanta.Database(cp); check("foreign file rejected", False)
except quanta.QuantaError as e:
    check("foreign file rejected", True, type(e).__name__)

# 4. Correctness vs numpy brute force, every metric, with and without PQ, with filters.
n, d, k = 6000, 64, 10
centres = rng.normal(size=(40, d)).astype(np.float32) * 3
X = (centres[rng.integers(0, 40, n)] + rng.normal(size=(n, d))).astype(np.float32)
Q = (centres[rng.integers(0, 40, 100)] + rng.normal(size=(100, d))).astype(np.float32)
meta = [{"g": int(i % 7), "year": int(2000 + i % 25), "tags": ["a", "b"] if i % 3 == 0 else ["c"]} for i in range(n)]
ids = [f"v{i}" for i in range(n)]

def exact(metric, Xs, q, kk):
    if metric == "l2":
        dist = ((Xs - q) ** 2).sum(1)
    elif metric == "dot":
        dist = -(Xs @ q)
    else:
        Xn = Xs / np.linalg.norm(Xs, axis=1, keepdims=True)
        dist = -(Xn @ (q / np.linalg.norm(q)))
    return np.argsort(dist, kind="stable")[:kk]

for metric in ["cosine", "l2", "dot"]:
    for pq in [False, True]:
        db = quanta.Database(dim=d, metric=metric, pq=pq, pq_train_after=2000, exact_threshold=100)
        db.upsert_batch(ids, X, meta)
        rec = []
        for q in Q:
            got = {h.id for h in db.search(q, k=k)}
            want = {ids[j] for j in exact(metric, X, q, k)}
            rec.append(len(got & want) / k)
        r = float(np.mean(rec))
        check(f"recall@10 vs brute force, metric={metric}, pq={pq}", r >= 0.95, f"{r:.3f}")
        # filtered
        mask = np.array([m["g"] == 3 and m["year"] >= 2010 for m in meta])
        sub = np.where(mask)[0]
        rec, bad = [], 0
        for q in Q[:50]:
            hits = db.search(q, k=k, filter={"g": 3, "year": {"$gte": 2010}})
            bad += sum(1 for h in hits if not (h.metadata["g"] == 3 and h.metadata["year"] >= 2010))
            want = {ids[sub[j]] for j in exact(metric, X[sub], q, k)}
            rec.append(len({h.id for h in hits} & want) / k)
        check(f"filtered search correct, metric={metric}, pq={pq}", bad == 0 and np.mean(rec) >= 0.95,
              f"{bad} violations, recall {np.mean(rec):.3f}, {mask.sum()} matching")

# 5. Filter operators against Python evaluation.
db = quanta.Database(dim=d, metric="l2", pq=False)
db.upsert_batch(ids[:2000], X[:2000], meta[:2000])
cases = [
    ({"tags": "a"}, lambda m: "a" in m["tags"]),
    ({"g": {"$in": [1, 2]}, "year": {"$lt": 2005}}, lambda m: m["g"] in (1, 2) and m["year"] < 2005),
    ({"$or": [{"g": 0}, {"year": 2024}]}, lambda m: m["g"] == 0 or m["year"] == 2024),
    ({"$not": {"g": {"$gte": 2}}}, lambda m: not m["g"] >= 2),
    ({"g": {"$nin": [0, 1, 2, 3, 4, 5]}}, lambda m: m["g"] == 6),
    ({"missing": {"$exists": False}}, lambda m: True),
]
for f, fn in cases:
    want = sum(1 for m in meta[:2000] if fn(m))
    hits = db.search(Q[0], k=2000, filter=f)
    ok = len(hits) == want and all(fn(h.metadata) for h in hits)
    check(f"filter {json.dumps(f)}", ok, f"{len(hits)}/{want}")

# 6. Updates, deletes, compaction, persistence round trip.
path2 = os.path.join(W, "life.qdb")
for f in (path2, path2 + ".wal"):
    if os.path.exists(f): os.remove(f)
db = quanta.Database(path2, dim=d, pq_train_after=1000)
db.upsert_batch(ids[:3000], X[:3000], meta[:3000])
for i in range(0, 3000, 2):
    db.delete(ids[i])
db.upsert("v1", X[5], {"moved": True})
hits = db.search(X[5], k=1)
check("update moves vector and metadata", hits[0].id in ("v1", "v5") and db["v1"]["metadata"] == {"moved": True})
check("deleted ids never returned", not any(int(h.id[1:]) % 2 == 0 for q in Q[:20] for h in db.search(q, k=20)))
before = db.stats()
db.compact()
after = db.stats()
db.close()
db = quanta.Database(path2)
check("compact + close + reopen keeps exactly the live records", len(db) == 1500 and "v1" in db and "v0" not in db,
      f"len={len(db)}, stats keys={sorted(after)[:4]}...")
db.close()

# 7. Python bytes <-> browser (written for the Node check).
db = quanta.Database(dim=16, metric="cosine")
for i in range(50):
    db.upsert(f"py{i}", rng.random(16, dtype=np.float32), {"from": "python", "i": i})
open(os.path.join(W, "from_python.qdb"), "wb").write(db.to_bytes())
check("Python to_bytes written for JS", True)

# 8. Bad input is rejected with clear errors, never crashes.
db = quanta.Database(dim=4)
bad = [
    ("wrong dimension", lambda: db.upsert("x", [1, 2, 3])),
    ("NaN in vector", lambda: db.upsert("x", [1, float("nan"), 0, 0])),
    ("zero vector with cosine", lambda: db.upsert("x", [0, 0, 0, 0])),
    ("empty id", lambda: db.upsert("", [1, 0, 0, 0])),
    ("metadata not an object", lambda: db.upsert("x", [1, 0, 0, 0], [1, 2])),
    ("unknown filter operator", lambda: db.search([1, 0, 0, 0], k=1, filter={"a": {"$regex": "x"}})),
    ("unknown option", lambda: quanta.Database(dim=4, ef_serch=10)),
    ("duplicate insert", lambda: (db.insert("dup", [1, 0, 0, 0]), db.insert("dup", [1, 0, 0, 0]))),
]
for name, fn in bad:
    try:
        fn(); check(f"rejects {name}", False, "accepted")
    except (ValueError, TypeError, quanta.QuantaError) as e:
        check(f"rejects {name}", True, f"{type(e).__name__}: {str(e)[:70]}")

check("k = 0 returns an empty list", db.search([1, 0, 0, 0], k=0) == [])

# 9. Threads: concurrent searches from many threads.
from concurrent.futures import ThreadPoolExecutor
db = quanta.Database(dim=d, pq=False)
db.upsert_batch(ids, X, meta)
expected = [db.search(q, k=5)[0].id for q in Q]
with ThreadPoolExecutor(8) as ex:
    got = list(ex.map(lambda q: db.search(q, k=5)[0].id, list(Q) * 10))
check("8 threads searching concurrently give consistent results", got == expected * 10)
batch = db.search_batch(Q, k=5)
check("search_batch equals individual searches", [b[0].id for b in batch] == expected)

fails = [r for r in results if not r[1]]
print(f"\n{len(results) - len(fails)}/{len(results)} scenario checks passed")
json.dump([{"name": n, "ok": o, "detail": dt} for n, o, dt in results], open(os.path.join(W, "scenarios.json"), "w"), indent=1)
sys.exit(1 if fails else 0)
