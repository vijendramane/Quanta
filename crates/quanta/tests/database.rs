//! End-to-end tests of the public `Database` API.

use quanta::rng::Rng;
use quanta::{Config, Database, Error, Filter, Metric, SearchOptions};
use serde_json::json;

/// Clustered data. The cluster centres are fixed, so sets generated with
/// different seeds (e.g. data and queries) come from the same distribution.
fn clustered(n: usize, dim: usize, seed: u64) -> Vec<Vec<f32>> {
    let clusters = 32;
    let mut centre_rng = Rng::new(1234);
    let centers: Vec<Vec<f32>> = (0..clusters)
        .map(|_| (0..dim).map(|_| centre_rng.gaussian()).collect())
        .collect();
    let mut rng = Rng::new(seed);
    (0..n)
        .map(|_| {
            let c = &centers[rng.below(clusters)];
            c.iter().map(|x| x + rng.gaussian() * 0.35).collect()
        })
        .collect()
}

fn config(dim: usize, metric: Metric) -> Config {
    let mut c = Config::new(dim, metric);
    c.search.exact_threshold = 64; // exercise the graph path on small test sets
    c
}

fn recall(
    db: &Database,
    data: &[Vec<f32>],
    queries: &[Vec<f32>],
    k: usize,
    opts: &SearchOptions,
) -> f64 {
    let mut hits = 0;
    for q in queries {
        let truth: Vec<String> = db
            .search(
                q,
                &SearchOptions::new(k).exact(true).include_metadata(false),
            )
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        let got = db.search(q, opts).unwrap();
        hits += got.iter().filter(|r| truth.contains(&r.id)).count();
    }
    let _ = data;
    hits as f64 / (queries.len() * k) as f64
}

#[test]
fn crud_basics() {
    let mut db = Database::in_memory(config(4, Metric::L2)).unwrap();
    assert!(db.is_empty());
    db.insert("a", &[1.0, 0.0, 0.0, 0.0], Some(json!({"n": 1})))
        .unwrap();
    db.insert("b", &[0.0, 1.0, 0.0, 0.0], None).unwrap();
    assert!(matches!(
        db.insert("a", &[0.0; 4], None),
        Err(Error::DuplicateId(_))
    ));
    assert_eq!(db.len(), 2);

    let rec = db.get("a").unwrap();
    assert_eq!(rec.vector, vec![1.0, 0.0, 0.0, 0.0]);
    assert_eq!(rec.metadata, Some(json!({"n": 1})));

    db.upsert("a", &[0.0, 0.0, 1.0, 0.0], Some(json!({"n": 2})))
        .unwrap();
    assert_eq!(db.len(), 2);
    assert_eq!(db.get("a").unwrap().metadata, Some(json!({"n": 2})));
    let hits = db
        .search(&[0.0, 0.0, 1.0, 0.0], &SearchOptions::new(5))
        .unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].id, "a");
    assert_eq!(hits[0].distance, 0.0);

    assert!(db.delete("a").unwrap());
    assert!(!db.delete("a").unwrap());
    assert!(db.get("a").is_none());
    assert_eq!(db.ids(), vec!["b".to_string()]);
    assert_eq!(db.stats().deleted, 2);
}

#[test]
fn input_validation() {
    let mut db = Database::in_memory(config(3, Metric::Cosine)).unwrap();
    assert!(matches!(
        db.upsert("x", &[1.0, 2.0], None),
        Err(Error::InvalidVector(_))
    ));
    assert!(matches!(
        db.upsert("x", &[0.0, 0.0, 0.0], None),
        Err(Error::InvalidVector(_))
    ));
    assert!(matches!(
        db.upsert("x", &[f32::NAN, 0.0, 1.0], None),
        Err(Error::InvalidVector(_))
    ));
    assert!(matches!(
        db.upsert("", &[1.0, 0.0, 0.0], None),
        Err(Error::InvalidVector(_))
    ));
    assert!(matches!(
        db.upsert("x", &[1.0, 0.0, 0.0], Some(json!([1, 2]))),
        Err(Error::InvalidMetadata(_))
    ));
    assert!(db.search(&[1.0], &SearchOptions::new(1)).is_err());
    assert!(db.is_empty());
    assert!(
        db.search(&[1.0, 0.0, 0.0], &SearchOptions::new(3))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn metrics_rank_correctly() {
    for metric in [Metric::Cosine, Metric::Dot, Metric::L2] {
        let data = clustered(3000, 32, 7);
        let mut db = Database::in_memory(config(32, metric)).unwrap();
        for (i, v) in data.iter().enumerate() {
            db.upsert(&i.to_string(), v, None).unwrap();
        }
        let queries = clustered(50, 32, 8);
        let r = recall(&db, &data, &queries, 10, &SearchOptions::new(10));
        assert!(r > 0.95, "{metric:?} recall {r}");
    }
}

#[test]
fn product_quantization_trains_and_keeps_recall() {
    let dim = 64;
    let data = clustered(6000, dim, 1);
    let mut cfg = config(dim, Metric::L2);
    cfg.pq.train_after = 2000;
    let mut db = Database::in_memory(cfg).unwrap();
    for (i, v) in data.iter().enumerate() {
        db.upsert(&format!("v{i}"), v, None).unwrap();
        if i + 1 == 1999 {
            assert!(!db.is_pq_trained());
        }
    }
    assert!(db.is_pq_trained());
    let stats = db.stats();
    assert_eq!(stats.pq_code_bytes, 32);
    assert_eq!(stats.compression_ratio, 8.0);

    let queries = clustered(100, dim, 2);
    let r = recall(&db, &data, &queries, 10, &SearchOptions::new(10));
    assert!(r > 0.9, "PQ + rerank recall at default ef {r}");
    let r = recall(&db, &data, &queries, 10, &SearchOptions::new(10).ef(400));
    assert!(r > 0.97, "PQ + rerank recall at ef=400 {r}");
}

#[test]
fn filters_selective_and_broad() {
    let dim = 16;
    let data = clustered(5000, dim, 3);
    let mut db = Database::in_memory(config(dim, Metric::Cosine)).unwrap();
    for (i, v) in data.iter().enumerate() {
        let meta = json!({"bucket": i % 100, "even": i % 2 == 0, "tags": [format!("t{}", i % 7)]});
        db.upsert(&i.to_string(), v, Some(meta)).unwrap();
    }
    let q = &data[0];

    // Selective: 50 matches -> exact path, must return exactly the true top-k among matches.
    let f = Filter::parse(&json!({"bucket": 42})).unwrap();
    let hits = db
        .search(q, &SearchOptions::new(10).filter(f.clone()))
        .unwrap();
    assert_eq!(hits.len(), 10);
    assert!(
        hits.iter()
            .all(|h| h.metadata.as_ref().unwrap()["bucket"] == 42)
    );
    let exact = db
        .search(q, &SearchOptions::new(10).filter(f).exact(true))
        .unwrap();
    assert_eq!(hits, exact);

    // Broad: half the data -> graph path with in-search filtering.
    let f =
        Filter::parse(&json!({"even": true, "tags": {"$in": ["t1", "t2", "t3", "t4"]}})).unwrap();
    let hits = db
        .search(q, &SearchOptions::new(20).filter(f.clone()))
        .unwrap();
    assert_eq!(hits.len(), 20);
    for h in &hits {
        let m = h.metadata.as_ref().unwrap();
        assert_eq!(m["even"], true);
    }
    let exact = db
        .search(q, &SearchOptions::new(20).filter(f).exact(true))
        .unwrap();
    let overlap = hits
        .iter()
        .filter(|h| exact.iter().any(|e| e.id == h.id))
        .count();
    assert!(overlap >= 17, "filtered recall {overlap}/20");

    // Nothing matches.
    let none = Filter::parse(&json!({"bucket": 1000})).unwrap();
    assert!(
        db.search(q, &SearchOptions::new(5).filter(none))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn deleted_records_never_returned() {
    let data = clustered(2000, 8, 4);
    let mut db = Database::in_memory(config(8, Metric::L2)).unwrap();
    for (i, v) in data.iter().enumerate() {
        db.upsert(&i.to_string(), v, None).unwrap();
    }
    for i in (0..2000).step_by(2) {
        db.delete(&i.to_string()).unwrap();
    }
    for q in data.iter().take(30) {
        for h in db.search(q, &SearchOptions::new(10)).unwrap() {
            assert!(h.id.parse::<usize>().unwrap() % 2 == 1);
        }
    }
}

#[test]
fn bytes_roundtrip_preserves_everything() {
    let data = clustered(3000, 16, 5);
    let mut cfg = config(16, Metric::Cosine);
    cfg.pq.train_after = 1000;
    let mut db = Database::in_memory(cfg).unwrap();
    for (i, v) in data.iter().enumerate() {
        db.upsert(&format!("id-{i}"), v, Some(json!({"i": i})))
            .unwrap();
    }
    db.delete("id-5").unwrap();
    let bytes = db.to_bytes().unwrap();
    let db2 = Database::from_bytes(&bytes).unwrap();
    assert_eq!(db2.len(), db.len());
    assert!(db2.is_pq_trained());
    for q in data.iter().take(20) {
        assert_eq!(
            db.search(q, &SearchOptions::new(5)).unwrap(),
            db2.search(q, &SearchOptions::new(5)).unwrap()
        );
    }
    // Corruption is detected.
    let mut bad = bytes.clone();
    let mid = bad.len() / 2;
    bad[mid] ^= 0x55;
    assert!(Database::from_bytes(&bad).is_err());
    assert!(Database::from_bytes(b"definitely not a database").is_err());
}

#[test]
fn file_persistence_wal_and_checkpoint() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("vectors.qdb");
    let data = clustered(1500, 12, 6);
    let mut cfg = config(12, Metric::L2);
    cfg.pq.train_after = 500;

    assert!(
        Database::open(&path, None).is_err(),
        "creating needs a config"
    );
    {
        let mut db = Database::open(&path, Some(cfg.clone())).unwrap();
        for (i, v) in data.iter().enumerate().take(1000) {
            db.upsert(&i.to_string(), v, Some(json!({"i": i}))).unwrap();
        }
        db.delete("3").unwrap();
        // Dropped without checkpoint: everything must come back from the WAL.
    }
    {
        let mut db = Database::open(&path, None).unwrap();
        assert_eq!(db.len(), 999);
        assert!(db.is_pq_trained());
        assert!(db.get("3").is_none());
        assert_eq!(db.get("10").unwrap().metadata, Some(json!({"i": 10})));
        db.checkpoint().unwrap();
        if cfg!(feature = "mmap") {
            assert!(
                db.stats().vector_mapped_bytes > 0,
                "vectors are memory-mapped after checkpoint"
            );
            assert_eq!(db.stats().vector_ram_bytes, 0);
        }
        for (i, v) in data.iter().enumerate().skip(1000) {
            db.upsert(&i.to_string(), v, None).unwrap();
        }
        db.close().unwrap();
    }
    let db = Database::open(&path, None).unwrap();
    assert_eq!(db.len(), 1499);
    let hits = db.search(&data[1200], &SearchOptions::new(1)).unwrap();
    assert_eq!(hits[0].id, "1200");
    assert!(db.stats().wal_bytes.unwrap() <= 8);
}

#[test]
fn recovers_from_torn_wal_write() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.qdb");
    {
        let mut db = Database::open(&path, Some(config(4, Metric::L2))).unwrap();
        db.upsert("a", &[1.0, 2.0, 3.0, 4.0], None).unwrap();
        db.upsert("b", &[4.0, 3.0, 2.0, 1.0], None).unwrap();
    }
    let wal = dir.path().join("db.qdb.wal");
    let len = std::fs::metadata(&wal).unwrap().len();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&wal)
        .unwrap()
        .set_len(len - 5)
        .unwrap();
    let mut db = Database::open(&path, None).unwrap();
    assert!(db.contains("a"));
    assert!(!db.contains("b"), "torn record is discarded");
    db.upsert("c", &[0.0, 0.0, 0.0, 1.0], None).unwrap();
    drop(db);
    let db = Database::open(&path, None).unwrap();
    assert_eq!(db.len(), 2);
}

#[test]
fn checkpoint_with_leftover_wal_is_idempotent() {
    // Simulates a crash after the snapshot rename but before the log was emptied.
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.qdb");
    let wal = dir.path().join("db.qdb.wal");
    {
        let mut db = Database::open(&path, Some(config(2, Metric::L2))).unwrap();
        db.upsert("a", &[1.0, 0.0], None).unwrap();
        db.upsert("b", &[0.0, 1.0], None).unwrap();
    }
    let saved_wal = std::fs::read(&wal).unwrap();
    {
        let mut db = Database::open(&path, None).unwrap();
        db.checkpoint().unwrap();
    }
    std::fs::write(&wal, saved_wal).unwrap();
    let db = Database::open(&path, None).unwrap();
    assert_eq!(db.len(), 2);
    assert_eq!(
        db.stats().deleted,
        0,
        "old log records were skipped, not re-applied"
    );
}

#[test]
fn locking_and_config_checks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.qdb");
    let db = Database::open(&path, Some(config(8, Metric::Cosine))).unwrap();
    assert!(matches!(Database::open(&path, None), Err(Error::Locked(_))));
    drop(db);
    assert!(matches!(
        Database::open(&path, Some(config(9, Metric::Cosine))),
        Err(Error::ConfigMismatch(_))
    ));
    assert!(matches!(
        Database::open(&path, Some(config(8, Metric::L2))),
        Err(Error::ConfigMismatch(_))
    ));
    let mut tuned = config(8, Metric::Cosine);
    tuned.hnsw.ef_search = 300;
    let db = Database::open(&path, Some(tuned)).unwrap();
    assert_eq!(db.config().hnsw.ef_search, 300);
    drop(db);

    let stored = Database::stored_config(&path).unwrap();
    assert_eq!(stored.dim, 8);
    assert_eq!(
        stored.hnsw.ef_search, 128,
        "override was not persisted without a checkpoint"
    );

    let junk = dir.path().join("junk.qdb");
    std::fs::write(&junk, vec![7u8; 1000]).unwrap();
    assert!(matches!(
        Database::open(&junk, None),
        Err(Error::Corrupted(_))
    ));
}

#[test]
fn compaction_reclaims_space_and_keeps_results() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.qdb");
    let data = clustered(2000, 8, 9);
    let mut db = Database::open(&path, Some(config(8, Metric::L2))).unwrap();
    for (i, v) in data.iter().enumerate() {
        db.upsert(&i.to_string(), v, Some(json!({"i": i}))).unwrap();
    }
    for i in 0..1000 {
        db.delete(&i.to_string()).unwrap();
    }
    db.checkpoint().unwrap();
    let before = std::fs::metadata(&path).unwrap().len();
    let q = &data[1500];
    let expected = db.search(q, &SearchOptions::new(5).exact(true)).unwrap();
    db.compact().unwrap();
    let after = std::fs::metadata(&path).unwrap().len();
    assert!(after < before * 2 / 3, "{after} vs {before}");
    assert_eq!(db.stats().deleted, 0);
    assert_eq!(db.len(), 1000);
    assert_eq!(
        db.search(q, &SearchOptions::new(5).exact(true)).unwrap(),
        expected
    );
    assert_eq!(db.search(q, &SearchOptions::new(1)).unwrap()[0].id, "1500");
    drop(db);
    let db = Database::open(&path, None).unwrap();
    assert_eq!(db.len(), 1000);
    assert_eq!(db.get("1999").unwrap().metadata, Some(json!({"i": 1999})));
}

#[test]
fn native_file_loads_from_bytes() {
    // A file written by the native library is byte-compatible with `from_bytes`
    // (which is what the browser build uses).
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.qdb");
    let mut db = Database::open(&path, Some(config(4, Metric::Dot))).unwrap();
    db.upsert("x", &[1.0, 2.0, 3.0, 4.0], Some(json!({"k": "v"})))
        .unwrap();
    db.close().unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let mem = Database::from_bytes(&bytes).unwrap();
    assert_eq!(mem.get("x").unwrap().metadata, Some(json!({"k": "v"})));
}

#[test]
fn batch_search_matches_single() {
    let data = clustered(1000, 8, 10);
    let mut db = Database::in_memory(config(8, Metric::L2)).unwrap();
    for (i, v) in data.iter().enumerate() {
        db.upsert(&i.to_string(), v, None).unwrap();
    }
    let flat: Vec<f32> = data[..20].concat();
    let batch = db.search_batch(&flat, &SearchOptions::new(3)).unwrap();
    for (i, res) in batch.iter().enumerate() {
        assert_eq!(res, &db.search(&data[i], &SearchOptions::new(3)).unwrap());
    }
    assert!(
        db.search_batch(&[1.0, 2.0, 3.0], &SearchOptions::new(3))
            .is_err()
    );
}

#[test]
fn reopen_without_mmap() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.qdb");
    let mut cfg = config(4, Metric::L2);
    cfg.storage.mmap = false;
    let mut db = Database::open(&path, Some(cfg.clone())).unwrap();
    db.upsert("a", &[1.0, 1.0, 1.0, 1.0], None).unwrap();
    db.close().unwrap();
    let db = Database::open(&path, Some(cfg)).unwrap();
    assert_eq!(db.stats().vector_mapped_bytes, 0);
    assert_eq!(db.get("a").unwrap().vector, vec![1.0; 4]);
}
