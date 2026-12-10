"""Tests for the Python bindings. Run with:  maturin develop --release && pytest"""

import gc
import threading

import numpy as np
import pytest

import quanta


def clustered(n, dim, seed=0):
    rng = np.random.default_rng(seed)
    centers = rng.normal(size=(32, dim))
    labels = rng.integers(0, 32, size=n)
    return (centers[labels] + rng.normal(scale=0.35, size=(n, dim))).astype(np.float32)


def test_module_info():
    assert quanta.__version__ == "0.1.0"
    assert quanta.simd_kernel() in {"avx2+fma", "neon", "scalar"}


def test_crud_and_search():
    db = quanta.Database(dim=3, metric="l2")
    db.upsert("a", np.array([1, 0, 0], np.float32), {"kind": "x", "n": 1, "tags": ["p", "q"]})
    db.upsert("b", [0.0, 1.0, 0.0], {"kind": "y"})
    db.insert("c", (0.9, 0.1, 0.0))
    assert len(db) == 3 and "a" in db and "zzz" not in db
    with pytest.raises(quanta.DuplicateIdError):
        db.insert("a", [0, 0, 1])

    hits = db.search(np.array([1.0, 0.0, 0.0]), k=2)
    assert [h.id for h in hits] == ["a", "c"]
    assert hits[0].distance == 0.0
    assert hits[0].metadata == {"kind": "x", "n": 1, "tags": ["p", "q"]}
    assert "SearchResult(id='a'" in repr(hits[0])
    assert hits[0].to_dict()["id"] == "a"

    only_y = db.search([1, 0, 0], k=5, filter={"kind": "y"})
    assert [h.id for h in only_y] == ["b"]

    rec = db.get("b")
    assert rec["id"] == "b" and rec["metadata"] == {"kind": "y"}
    assert rec["vector"].dtype == np.float32 and rec["vector"].tolist() == [0, 1, 0]
    assert db["b"]["id"] == "b"
    with pytest.raises(KeyError):
        db["nope"]
    assert db.get("nope") is None

    assert db.delete("a") is True and db.delete("a") is False
    assert db.ids() == ["b", "c"]
    assert db.stats()["deleted"] == 1


def test_validation_errors():
    with pytest.raises(ValueError, match="dim is required"):
        quanta.Database()
    with pytest.raises(ValueError, match="dim"):
        quanta.Database(dim=0)
    with pytest.raises(TypeError, match="unexpected keyword argument 'ef'"):
        quanta.Database(dim=4, ef=10)
    with pytest.raises(ValueError, match="unknown metric|invalid configuration"):
        quanta.Database(dim=4, metric="hamming")
    db = quanta.Database(dim=2)
    with pytest.raises(ValueError, match="expected 2 dimensions"):
        db.upsert("x", [1, 2, 3])
    with pytest.raises(ValueError, match="all-zero"):
        db.upsert("x", [0, 0])
    with pytest.raises(ValueError, match="finite"):
        db.upsert("x", [float("nan"), 1])
    with pytest.raises(ValueError, match="metadata"):
        db.upsert("x", [1, 0], [1, 2])  # metadata must be a dict
    with pytest.raises(TypeError):
        db.upsert("x", [1, 0], {"bad": object()})
    with pytest.raises(TypeError):
        db.upsert("x", "not a vector")
    with pytest.raises(ValueError, match="unknown operator"):
        db.search([1, 0], filter={"a": {"$regex": "x"}})
    assert len(db) == 0


def test_numpy_scalars_in_metadata():
    db = quanta.Database(dim=2)
    db.upsert("x", [1, 0], {"i": np.int64(5), "f": np.float32(0.5), "b": np.bool_(True)})
    assert db.get("x")["metadata"] == {"i": 5, "f": 0.5, "b": True}


def test_batch_insert_pq_and_recall():
    dim = 64
    data = clustered(6000, dim, seed=1)
    db = quanta.Database(dim=dim, metric="cosine", pq_train_after=2000, exact_threshold=64)
    ids = [f"v{i}" for i in range(len(data))]
    db.upsert_batch(ids, data, [{"group": i % 10} for i in range(len(data))])
    assert len(db) == 6000
    assert db.pq_trained
    st = db.stats()
    assert st["pq_code_bytes"] == 16 and st["compression_ratio"] == 16.0

    queries = clustered(100, dim, seed=2)
    truth = db.search_batch(queries, k=10, exact=True, include_metadata=False)
    approx = db.search_batch(queries, k=10, ef=256, include_metadata=False)
    hits = sum(len({h.id for h in a} & {t.id for t in tr}) for a, tr in zip(approx, truth))
    assert hits / 1000 > 0.9

    grouped = db.search(queries[0], k=10, filter={"group": {"$in": [3, 4]}})
    assert len(grouped) == 10 and all(h.metadata["group"] in (3, 4) for h in grouped)

    with pytest.raises(ValueError):
        db.upsert_batch(["a", "b"], data[:3])
    with pytest.raises(ValueError):
        db.upsert_batch(["a"], np.zeros((1, 5), np.float32) + 1)


def test_float64_and_list_inputs():
    db = quanta.Database(dim=4, metric="dot")
    db.upsert_batch(["a", "b"], np.array([[1, 0, 0, 0], [0, 1, 0, 0]], dtype=np.float64))
    db.upsert_batch(["c"], [[0, 0, 1, 0]])
    assert db.search(np.array([0, 0, 2, 0], np.float64), k=1)[0].id == "c"


def test_file_persistence(tmp_path):
    path = tmp_path / "vectors.qdb"
    data = clustered(1200, 16, seed=3)
    with pytest.raises(ValueError, match="does not exist"):
        quanta.Database(path)

    db = quanta.Database(path, dim=16, metric="l2", pq_train_after=500)
    db.upsert_batch([str(i) for i in range(1000)], data[:1000], [{"i": i} for i in range(1000)])
    db.delete("7")
    del db  # no close(): the write-ahead log must recover everything
    gc.collect()

    db = quanta.Database(path)
    assert len(db) == 999 and "7" not in db and db.pq_trained
    assert db.get("42")["metadata"] == {"i": 42}
    assert db.path == str(path)
    with pytest.raises(quanta.LockedError):
        quanta.Database(path)
    db.checkpoint()
    assert db.stats()["vector_mapped_bytes"] > 0
    db.close()
    db.close()  # idempotent
    with pytest.raises(quanta.QuantaError, match="closed"):
        len(db)

    with pytest.raises(ValueError, match="mismatch"):
        quanta.Database(path, dim=8)
    with quanta.Database(path, ef_search=300) as db:
        assert db.config["hnsw"]["ef_search"] == 300
        assert db.config["dim"] == 16
        db.upsert_batch([str(i) for i in range(1000, 1200)], data[1000:])
        assert db.search(data[1100], k=1)[0].id == "1100"
    with quanta.Database(path) as db:
        assert len(db) == 1199


def test_corrupted_file(tmp_path):
    bad = tmp_path / "bad.qdb"
    bad.write_bytes(b"\x00" * 500)
    with pytest.raises(quanta.CorruptedError):
        quanta.Database(bad)


def test_bytes_roundtrip_and_compact():
    db = quanta.Database(dim=8, metric="l2")
    data = clustered(500, 8, seed=4)
    db.upsert_batch([str(i) for i in range(500)], data)
    for i in range(0, 500, 2):
        db.delete(str(i))
    db.compact()
    assert db.stats()["deleted"] == 0 and len(db) == 250
    blob = db.to_bytes()
    assert isinstance(blob, bytes)
    db2 = quanta.Database.from_bytes(blob)
    assert [h.id for h in db2.search(data[1], k=3)] == [h.id for h in db.search(data[1], k=3)]
    with pytest.raises(quanta.CorruptedError):
        quanta.Database.from_bytes(blob[:-10])


def test_text_embedder():
    v = quanta.embed_text("vector search at the edge", 256)
    assert v.shape == (256,) and v.dtype == np.float32
    assert abs(float(np.linalg.norm(v)) - 1) < 1e-5
    db = quanta.Database(dim=256)
    for i, t in enumerate(["rust systems programming", "chocolate cake recipe", "nearest neighbour vector search"]):
        db.upsert(str(i), quanta.embed_text(t, 256), {"text": t})
    assert db.search(quanta.embed_text("searching vectors", 256), k=1)[0].metadata["text"].startswith("nearest")


def test_concurrent_readers():
    db = quanta.Database(dim=32, metric="l2", exact_threshold=10)
    data = clustered(3000, 32, seed=5)
    db.upsert_batch([str(i) for i in range(3000)], data)
    errors = []

    def worker(offset):
        try:
            for i in range(offset, 3000, 300):
                assert db.search(data[i], k=1)[0].id == str(i)
        except Exception as e:  # pragma: no cover - reported below
            errors.append(e)

    threads = [threading.Thread(target=worker, args=(o,)) for o in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
