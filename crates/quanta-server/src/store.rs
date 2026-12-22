//! Collections: one Quanta database file per collection, plus the change log that lets devices
//! sync incrementally.
//!
//! Consistency model. Every write to a collection is serialised by the collection's writer lock:
//! the Quanta file is updated first (durably when `storage.sync_writes`), then the change log in
//! SQLite records the new sequence number for each touched id. A record is therefore always in
//! the Quanta file before any device can learn about its sequence number. If the process dies
//! between the two steps, `reconcile` repairs the log the next time the collection opens.

use crate::config::Config;
use crate::db::{Db, now};
use crate::embed::EmbeddingSpec;
use crate::error::{ApiError, ApiResult};
use bytes::Bytes;
use parking_lot::{Mutex, RwLock};
use quanta::{Database, Metric, SearchOptions};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

/// Registry row of a collection.
#[derive(Clone, Debug, Serialize)]
pub struct CollectionInfo {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub description: String,
    pub dimension: usize,
    pub metric: String,
    pub embedding: Option<EmbeddingSpec>,
    pub record_count: u64,
    pub seq: u64,
    #[serde(skip)]
    pub floor_seq: u64,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(skip)]
    pub config: quanta::Config,
}

impl CollectionInfo {
    fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CollectionInfo> {
        let embedding: Option<String> = r.get("embedding")?;
        let config: String = r.get("config")?;
        Ok(CollectionInfo {
            id: r.get("id")?,
            project_id: r.get("project_id")?,
            name: r.get("name")?,
            description: r.get("description")?,
            dimension: r.get::<_, i64>("dim")? as usize,
            metric: r.get("metric")?,
            embedding: embedding.and_then(|e| serde_json::from_str(&e).ok()),
            record_count: r.get::<_, i64>("record_count")? as u64,
            seq: r.get::<_, i64>("seq")? as u64,
            floor_seq: r.get::<_, i64>("floor_seq")? as u64,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
            config: quanta::Config::from_json(&config).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?,
        })
    }
}

const SELECT_COLLECTION: &str = "SELECT id, project_id, name, description, dim, metric, embedding, config, record_count, seq, floor_seq, created_at, updated_at FROM collections";

/// Index options a collection can be created with.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IndexOptions {
    pub m: Option<usize>,
    pub ef_construction: Option<usize>,
    pub ef_search: Option<usize>,
    pub compression: Option<bool>,
    pub compression_subspaces: Option<usize>,
}

/// A record to write; the vector is already computed.
pub struct NewRecord {
    pub id: String,
    pub vector: Vec<f32>,
    pub metadata: Option<Value>,
}

#[derive(Serialize)]
pub struct Hit {
    pub id: String,
    pub distance: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vector: Option<Vec<f32>>,
}

#[derive(Serialize)]
pub struct SyncRecord {
    pub id: String,
    /// Little-endian `f32` vector, base64-encoded.
    pub vector: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

#[derive(Serialize)]
pub struct ChangePage {
    /// True when the device must download a fresh snapshot (it was offline longer than the
    /// tombstone retention window, or the collection was rebuilt).
    pub reset: bool,
    pub since: u64,
    /// Pass this as `since` in the next call.
    pub next: u64,
    pub latest: u64,
    pub has_more: bool,
    pub upserts: Vec<SyncRecord>,
    pub deletes: Vec<String>,
}

/// An open collection.
pub struct Handle {
    pub id: String,
    pub project_id: String,
    pub metric: Metric,
    pub dim: usize,
    db: RwLock<Database>,
    writer: Mutex<()>,
    seq: AtomicU64,
    generation: AtomicU64,
    dirty: AtomicBool,
    last_used: AtomicI64,
    last_checkpoint: AtomicI64,
    snapshot: Mutex<Option<(u64, u64, Bytes)>>,
}

impl Handle {
    fn touch(&self) {
        self.last_used.store(now(), Ordering::Relaxed);
    }
    pub fn seq(&self) -> u64 {
        self.seq.load(Ordering::Acquire)
    }
    pub fn etag(&self) -> String {
        format!(
            "\"{}-{}\"",
            self.seq(),
            self.generation.load(Ordering::Acquire)
        )
    }
    pub fn len(&self) -> usize {
        self.db.read().len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn stats(&self) -> quanta::Stats {
        self.db.read().stats()
    }
}

pub struct Store {
    cfg: Arc<Config>,
    db: Db,
    open: Mutex<HashMap<String, Arc<Handle>>>,
    open_lock: Mutex<()>,
}

impl Store {
    pub fn new(cfg: Arc<Config>, db: Db) -> std::io::Result<Store> {
        std::fs::create_dir_all(cfg.collections_dir())?;
        Ok(Store {
            cfg,
            db,
            open: Mutex::new(HashMap::new()),
            open_lock: Mutex::new(()),
        })
    }

    fn path_for(&self, collection_id: &str) -> PathBuf {
        self.cfg
            .collections_dir()
            .join(format!("{collection_id}.qdb"))
    }

    pub fn open_count(&self) -> usize {
        self.open.lock().len()
    }

    // ------------------------------------------------------------------ registry

    pub async fn list(&self, project_id: &str) -> ApiResult<Vec<CollectionInfo>> {
        let pid = project_id.to_string();
        self.db
            .call(move |c| {
                let mut stmt = c.prepare(&format!(
                    "{SELECT_COLLECTION} WHERE project_id = ?1 ORDER BY name"
                ))?;
                let rows = stmt.query_map([pid], CollectionInfo::from_row)?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .await
    }

    pub async fn find(&self, project_id: &str, name: &str) -> ApiResult<CollectionInfo> {
        let (pid, n) = (project_id.to_string(), name.to_string());
        self.db
            .call(move |c| {
                c.query_row(
                    &format!("{SELECT_COLLECTION} WHERE project_id = ?1 AND name = ?2"),
                    params![pid, n],
                    CollectionInfo::from_row,
                )
                .optional()?
                .ok_or_else(|| ApiError::not_found("collection"))
            })
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create(
        &self,
        project_id: &str,
        name: &str,
        description: &str,
        dimension: usize,
        metric: Metric,
        embedding: Option<EmbeddingSpec>,
        options: &IndexOptions,
    ) -> ApiResult<CollectionInfo> {
        let mut config = quanta::Config::new(dimension, metric);
        if let Some(m) = options.m {
            config.hnsw.m = m;
        }
        if let Some(ef) = options.ef_construction {
            config.hnsw.ef_construction = ef;
        }
        if let Some(ef) = options.ef_search {
            config.hnsw.ef_search = ef;
        }
        if let Some(c) = options.compression {
            config.pq.enabled = c;
        }
        if options.compression_subspaces.is_some() {
            config.pq.subspaces = options.compression_subspaces;
        }
        config.storage.sync_every_write = false;
        config.validate().map_err(ApiError::from)?;

        let id = crate::security::new_id("col");
        let path = self.path_for(&id);
        // Create the file first so a failure leaves no registry row behind.
        let cfg2 = config.clone();
        let p2 = path.clone();
        tokio::task::spawn_blocking(move || Database::open(&p2, Some(cfg2))?.close())
            .await?
            .map_err(ApiError::from)?;

        let max = self.cfg.limits.max_collections_per_project as i64;
        let (pid, n, d) = (
            project_id.to_string(),
            name.to_string(),
            description.to_string(),
        );
        let emb = embedding
            .as_ref()
            .map(|e| serde_json::to_string(e).expect("serialisable"));
        let cfg_json = config.to_json();
        let metric_name = metric.name().to_string();
        let id2 = id.clone();
        let result = self
            .db
            .call(move |c| {
                let tx = c.transaction()?;
                let count: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM collections WHERE project_id = ?1",
                    [&pid],
                    |r| r.get(0),
                )?;
                if count >= max {
                    return Err(ApiError::limit(format!(
                        "this project already has the maximum of {max} collections"
                    )));
                }
                let t = now();
                let inserted = tx.execute(
                    "INSERT INTO collections (id, project_id, name, description, dim, metric, embedding, config, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
                     ON CONFLICT (project_id, name) DO NOTHING",
                    params![id2, pid, n, d, dimension as i64, metric_name, emb, cfg_json, t],
                )?;
                if inserted == 0 {
                    return Err(ApiError::conflict(format!("a collection named {n:?} already exists")));
                }
                tx.commit()?;
                Ok(())
            })
            .await;
        if let Err(e) = result {
            remove_files(&path);
            return Err(e);
        }
        self.find(project_id, name).await
    }

    pub async fn update_description(
        &self,
        info: &CollectionInfo,
        description: &str,
    ) -> ApiResult<()> {
        let (id, d) = (info.id.clone(), description.to_string());
        self.db
            .call(move |c| {
                c.execute(
                    "UPDATE collections SET description = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, d, now()],
                )?;
                Ok(())
            })
            .await
    }

    pub async fn delete(&self, info: &CollectionInfo) -> ApiResult<()> {
        let id = info.id.clone();
        let handle = self.open.lock().remove(&id);
        if let Some(h) = handle {
            // Wait for in-flight writes, then drop our reference; the file lock is released
            // once the last request using the handle finishes.
            let _w = h.writer.lock();
        }
        let id2 = id.clone();
        self.db
            .call(move |c| {
                let tx = c.transaction()?;
                tx.execute(
                    "DELETE FROM record_changes WHERE collection_id = ?1",
                    [&id2],
                )?;
                tx.execute("DELETE FROM collections WHERE id = ?1", [&id2])?;
                tx.commit()?;
                Ok(())
            })
            .await?;
        remove_files(&self.path_for(&id));
        Ok(())
    }

    /// Total bytes on disk used by a project's collections.
    pub async fn project_storage_bytes(&self, project_id: &str) -> ApiResult<u64> {
        let cols = self.list(project_id).await?;
        Ok(cols
            .iter()
            .map(|c| file_size(&self.path_for(&c.id)) + file_size(&wal_path(&self.path_for(&c.id))))
            .sum())
    }

    pub fn collection_bytes(&self, collection_id: &str) -> u64 {
        let p = self.path_for(collection_id);
        file_size(&p) + file_size(&wal_path(&p))
    }

    // ------------------------------------------------------------------ handles

    /// Open (or reuse) the collection's database.
    pub async fn handle(self: &Arc<Self>, info: &CollectionInfo) -> ApiResult<Arc<Handle>> {
        if let Some(h) = self.open.lock().get(&info.id) {
            h.touch();
            return Ok(h.clone());
        }
        let store = self.clone();
        let info = info.clone();
        tokio::task::spawn_blocking(move || store.open_blocking(&info)).await?
    }

    fn open_blocking(&self, info: &CollectionInfo) -> ApiResult<Arc<Handle>> {
        let _g = self.open_lock.lock();
        if let Some(h) = self.open.lock().get(&info.id) {
            return Ok(h.clone());
        }
        let path = self.path_for(&info.id);
        if !path.exists() {
            return Err(ApiError::internal(format!(
                "collection file {} is missing",
                path.display()
            )));
        }
        let mut config = info.config.clone();
        config.storage.sync_every_write = false;
        let db = Database::open(&path, Some(config)).map_err(|e| match e {
            quanta::Error::Locked(_) => ApiError::internal(format!(
                "collection {} is locked by another process (is a second server using the same data directory?)",
                info.id
            )),
            other => ApiError::internal(format!("opening collection {}: {other}", info.id)),
        })?;
        let metric = db.config().metric;
        let handle = Arc::new(Handle {
            id: info.id.clone(),
            project_id: info.project_id.clone(),
            metric,
            dim: db.config().dim,
            db: RwLock::new(db),
            writer: Mutex::new(()),
            seq: AtomicU64::new(info.seq),
            generation: AtomicU64::new(0),
            dirty: AtomicBool::new(false),
            last_used: AtomicI64::new(now()),
            last_checkpoint: AtomicI64::new(now()),
            snapshot: Mutex::new(None),
        });
        self.reconcile(&handle)?;
        self.open.lock().insert(info.id.clone(), handle.clone());
        tracing::debug!(collection = %info.id, "opened collection");
        Ok(handle)
    }

    /// Repair the change log after a crash between the two write steps.
    fn reconcile(&self, h: &Handle) -> ApiResult<()> {
        let id = h.id.clone();
        let logged: HashSet<String> = self.db.call_blocking(|c| {
            let mut stmt = c.prepare(
                "SELECT record_id FROM record_changes WHERE collection_id = ?1 AND deleted = 0",
            )?;
            let rows = stmt.query_map([&id], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<Result<HashSet<_>, _>>()?)
        })?;
        let present: HashSet<String> = h.db.read().ids().into_iter().collect();
        let missing_log: Vec<&String> = present.difference(&logged).collect();
        let stale_log: Vec<&String> = logged.difference(&present).collect();
        if missing_log.is_empty() && stale_log.is_empty() {
            return Ok(());
        }
        tracing::warn!(
            collection = %h.id,
            missing = missing_log.len(),
            stale = stale_log.len(),
            "repairing sync log after an interrupted write"
        );
        let ups: Vec<String> = missing_log.into_iter().cloned().collect();
        let dels: Vec<String> = stale_log.into_iter().cloned().collect();
        let count = present.len() as i64;
        let seq = self.log_changes(&h.id, h.seq(), &ups, &dels, count)?;
        h.seq.store(seq, Ordering::Release);
        Ok(())
    }

    /// Record changes in SQLite; returns the new collection sequence number.
    fn log_changes(
        &self,
        collection_id: &str,
        base_seq: u64,
        upserted: &[String],
        deleted: &[String],
        record_count: i64,
    ) -> ApiResult<u64> {
        let cid = collection_id.to_string();
        self.db.call_blocking(|c| {
            let tx = c.transaction()?;
            let t = now();
            let mut seq = base_seq as i64;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO record_changes (collection_id, record_id, seq, deleted, changed_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (collection_id, record_id) DO UPDATE
                     SET seq = excluded.seq, deleted = excluded.deleted, changed_at = excluded.changed_at",
                )?;
                for id in upserted {
                    seq += 1;
                    stmt.execute(params![cid, id, seq, 0, t])?;
                }
                for id in deleted {
                    seq += 1;
                    stmt.execute(params![cid, id, seq, 1, t])?;
                }
            }
            tx.execute(
                "UPDATE collections SET seq = ?2, record_count = ?3, updated_at = ?4 WHERE id = ?1",
                params![cid, seq, record_count, t],
            )?;
            tx.commit()?;
            Ok(seq as u64)
        })
    }

    // ------------------------------------------------------------------ writes

    /// Validate records without touching the database (so a batch is all-or-nothing).
    pub fn validate_records(&self, h: &Handle, records: &[NewRecord]) -> ApiResult<()> {
        let limits = &self.cfg.limits;
        let mut seen = HashSet::new();
        for (i, r) in records.iter().enumerate() {
            let at = |m: String| ApiError::bad_request(format!("record {i} ({:?}): {m}", r.id));
            if r.id.is_empty() {
                return Err(at("id must not be empty".into()));
            }
            if r.id.len() > quanta::MAX_ID_LEN {
                return Err(at(format!(
                    "id is longer than {} bytes",
                    quanta::MAX_ID_LEN
                )));
            }
            if r.id.chars().any(char::is_control) {
                return Err(at("id must not contain control characters".into()));
            }
            if !seen.insert(r.id.as_str()) {
                return Err(at("id appears more than once in this batch".into()));
            }
            if r.vector.len() != h.dim {
                return Err(at(format!(
                    "vector has {} dimensions, collection expects {}",
                    r.vector.len(),
                    h.dim
                )));
            }
            if r.vector.iter().any(|x| !x.is_finite()) {
                return Err(at("vector contains NaN or infinity".into()));
            }
            if h.metric == Metric::Cosine && r.vector.iter().all(|x| *x == 0.0) {
                return Err(at(
                    "an all-zero vector has no direction (cosine metric)".into()
                ));
            }
            match &r.metadata {
                None | Some(Value::Null) | Some(Value::Object(_)) => {}
                Some(_) => return Err(at("metadata must be a JSON object".into())),
            }
            if let Some(m) = &r.metadata {
                let size = serde_json::to_vec(m).map(|v| v.len()).unwrap_or(usize::MAX);
                if size > limits.max_metadata_bytes {
                    return Err(at(format!(
                        "metadata is {size} bytes; the limit is {}",
                        limits.max_metadata_bytes
                    )));
                }
            }
        }
        Ok(())
    }

    /// Insert or replace records. Blocking: call from a blocking context.
    pub fn upsert_blocking(&self, h: &Handle, records: Vec<NewRecord>) -> ApiResult<u64> {
        self.validate_records(h, &records)?;
        let _w = h.writer.lock();
        h.touch();
        let ids: Vec<String> = records.iter().map(|r| r.id.clone()).collect();
        let count = {
            let mut db = h.db.write();
            let new_ids = ids.iter().filter(|id| !db.contains(id)).count() as u64;
            let max = self.cfg.limits.max_records_per_collection;
            if db.len() as u64 + new_ids > max {
                return Err(ApiError::limit(format!(
                    "a collection can hold at most {max} records"
                )));
            }
            for r in records {
                let meta = match r.metadata {
                    Some(Value::Null) => None,
                    other => other,
                };
                db.upsert(&r.id, &r.vector, meta)?;
            }
            if self.cfg.storage.sync_writes {
                db.flush()?;
            }
            db.len() as i64
        };
        let seq = self.log_changes(&h.id, h.seq(), &ids, &[], count)?;
        h.seq.store(seq, Ordering::Release);
        h.dirty.store(true, Ordering::Release);
        Ok(seq)
    }

    /// Delete records; returns (number that existed, new seq).
    pub fn delete_blocking(&self, h: &Handle, ids: &[String]) -> ApiResult<(usize, u64)> {
        let _w = h.writer.lock();
        h.touch();
        let (removed, count) = {
            let mut db = h.db.write();
            let mut removed = Vec::new();
            for id in ids {
                if db.delete(id)? {
                    removed.push(id.clone());
                }
            }
            if self.cfg.storage.sync_writes && !removed.is_empty() {
                db.flush()?;
            }
            (removed, db.len() as i64)
        };
        if removed.is_empty() {
            return Ok((0, h.seq()));
        }
        let seq = self.log_changes(&h.id, h.seq(), &[], &removed, count)?;
        h.seq.store(seq, Ordering::Release);
        h.dirty.store(true, Ordering::Release);
        Ok((removed.len(), seq))
    }

    // ------------------------------------------------------------------ reads

    pub fn get(&self, h: &Handle, id: &str) -> Option<quanta::Record> {
        h.touch();
        h.db.read().get(id)
    }

    /// With `auto_exact`, small collections are compared in full: it takes about a millisecond
    /// and never misses a match, which the approximate index can.
    pub fn search_blocking(
        &self,
        h: &Handle,
        vector: &[f32],
        mut opts: SearchOptions,
        auto_exact: bool,
        include_vectors: bool,
    ) -> ApiResult<Vec<Hit>> {
        /// Records x dimension compared per query; the SDK uses the same limit on devices.
        const EXACT_LIMIT: usize = 20_000 * 512;
        h.touch();
        let db = h.db.read();
        if auto_exact && db.len().saturating_mul(vector.len()) <= EXACT_LIMIT {
            opts = opts.exact(true);
        }
        let hits = db.search(vector, &opts)?;
        Ok(hits
            .into_iter()
            .map(|r| {
                let score = match h.metric {
                    Metric::Cosine => Some(1.0 - r.distance),
                    Metric::Dot => Some(-r.distance),
                    Metric::L2 => None,
                };
                let vector = include_vectors
                    .then(|| db.get(&r.id).map(|rec| rec.vector))
                    .flatten();
                Hit {
                    id: r.id,
                    distance: r.distance,
                    score,
                    metadata: r.metadata,
                    vector,
                }
            })
            .collect())
    }

    /// The whole collection as a `.qdb` byte image, cached per version.
    pub fn snapshot_blocking(&self, h: &Handle) -> ApiResult<(Bytes, u64)> {
        h.touch();
        let seq = h.seq();
        let generation = h.generation.load(Ordering::Acquire);
        if let Some((s, g, b)) = &*h.snapshot.lock()
            && *s == seq
            && *g == generation
        {
            return Ok((b.clone(), seq));
        }
        // Hold the writer lock so the image and its sequence number agree.
        let _w = h.writer.lock();
        let seq = h.seq();
        let bytes = Bytes::from(h.db.read().to_bytes()?);
        *h.snapshot.lock() = Some((seq, h.generation.load(Ordering::Acquire), bytes.clone()));
        Ok((bytes, seq))
    }

    /// Changes after `since`, at most `limit` of them.
    pub fn changes_blocking(
        &self,
        h: &Handle,
        floor_seq: u64,
        since: u64,
        limit: usize,
    ) -> ApiResult<ChangePage> {
        h.touch();
        let latest = h.seq();
        if since < floor_seq || since > latest {
            return Ok(ChangePage {
                reset: true,
                since,
                next: latest,
                latest,
                has_more: false,
                upserts: vec![],
                deletes: vec![],
            });
        }
        let id = h.id.clone();
        let rows: Vec<(String, u64, bool)> = self.db.call_blocking(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT record_id, seq, deleted FROM record_changes
                 WHERE collection_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![id, since as i64, limit as i64 + 1], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)? as u64,
                    r.get::<_, i64>(2)? != 0,
                ))
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })?;
        let has_more = rows.len() > limit;
        let rows = &rows[..rows.len().min(limit)];
        let last_row = rows.last().map(|r| r.1).unwrap_or(since);
        // With nothing left, everything up to `latest` has been seen (sequence numbers of
        // records changed again later are skipped, so gaps are normal).
        let next = if has_more {
            last_row
        } else {
            last_row.max(latest)
        };
        let db = h.db.read();
        let mut upserts = Vec::new();
        let mut deletes = Vec::new();
        for (rid, _, deleted) in rows {
            match (deleted, db.get(rid)) {
                (false, Some(rec)) => upserts.push(SyncRecord {
                    id: rec.id,
                    vector: encode_vector(&rec.vector),
                    metadata: rec.metadata,
                }),
                // Logged as live but gone: deleted after this page's query; send a delete.
                _ => deletes.push(rid.clone()),
            }
        }
        Ok(ChangePage {
            reset: false,
            since,
            next,
            latest,
            has_more,
            upserts,
            deletes,
        })
    }

    /// Live record ids in id order, for browsing.
    pub async fn list_ids(
        &self,
        collection_id: &str,
        after: &str,
        limit: usize,
    ) -> ApiResult<Vec<String>> {
        let (cid, a) = (collection_id.to_string(), after.to_string());
        self.db
            .call(move |c| {
                let mut stmt = c.prepare(
                    "SELECT record_id FROM record_changes WHERE collection_id = ?1 AND deleted = 0
                     AND record_id > ?2 ORDER BY record_id LIMIT ?3",
                )?;
                let rows = stmt.query_map(params![cid, a, limit as i64], |r| r.get(0))?;
                Ok(rows.collect::<Result<Vec<String>, _>>()?)
            })
            .await
    }

    // ------------------------------------------------------------------ maintenance

    /// Checkpoint dirty collections, compact heavily-deleted ones and close idle ones.
    pub fn maintain(&self, force_checkpoint: bool) {
        let handles: Vec<Arc<Handle>> = self.open.lock().values().cloned().collect();
        let t = now();
        for h in handles {
            let due = t - h.last_checkpoint.load(Ordering::Relaxed)
                >= self.cfg.storage.checkpoint_interval_secs as i64;
            if h.dirty.load(Ordering::Acquire) && (due || force_checkpoint) {
                let _w = h.writer.lock();
                let mut db = h.db.write();
                let stats = db.stats();
                let total = stats.count + stats.deleted;
                let compact = stats.deleted > 1000
                    && total > 0
                    && stats.deleted as f64 / total as f64
                        >= self.cfg.storage.compact_deleted_ratio;
                let result = if compact {
                    tracing::info!(collection = %h.id, deleted = stats.deleted, "compacting collection");
                    h.generation.fetch_add(1, Ordering::AcqRel);
                    db.compact()
                } else {
                    db.checkpoint()
                };
                match result {
                    Ok(()) => {
                        h.dirty.store(false, Ordering::Release);
                        h.last_checkpoint.store(t, Ordering::Relaxed);
                    }
                    Err(e) => tracing::error!(collection = %h.id, "checkpoint failed: {e}"),
                }
            }
            let idle =
                t - h.last_used.load(Ordering::Relaxed) >= self.cfg.storage.idle_close_secs as i64;
            if idle && !h.dirty.load(Ordering::Acquire) && !force_checkpoint {
                let mut open = self.open.lock();
                // Only close when no request holds the handle.
                if Arc::strong_count(&h) == 2 {
                    open.remove(&h.id);
                    tracing::debug!(collection = %h.id, "closed idle collection");
                }
            }
        }
    }

    /// Drop deletion markers older than the retention window and raise each collection's
    /// floor so devices that missed them re-download.
    pub fn prune_tombstones(&self) {
        let cutoff = now() - (self.cfg.sync.tombstone_retention_days as i64) * 86_400;
        let result = self.db.call_blocking(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "UPDATE collections SET floor_seq = MAX(floor_seq, COALESCE((
                    SELECT MAX(seq) FROM record_changes rc
                    WHERE rc.collection_id = collections.id AND rc.deleted = 1 AND rc.changed_at < ?1
                 ), 0))",
                [cutoff],
            )?;
            let n = tx.execute(
                "DELETE FROM record_changes WHERE deleted = 1 AND changed_at < ?1",
                [cutoff],
            )?;
            tx.commit()?;
            Ok(n)
        });
        match result {
            Ok(n) if n > 0 => tracing::info!(removed = n, "pruned old deletion markers"),
            Ok(_) => {}
            Err(e) => tracing::warn!("tombstone pruning failed: {}", e.message),
        }
    }

    /// Checkpoint everything and close all collections (shutdown).
    pub fn close_all(&self) {
        self.maintain(true);
        let handles: Vec<_> = self.open.lock().drain().collect();
        for (id, h) in handles {
            match Arc::try_unwrap(h) {
                Ok(h) => {
                    if let Err(e) = h.db.into_inner().close() {
                        tracing::error!(collection = %id, "close failed: {e}");
                    }
                }
                Err(_) => tracing::warn!(collection = %id, "collection still in use at shutdown"),
            }
        }
    }

    /// Copy every collection file into `dir` (used by `quanta-server backup`).
    /// Write a consistent image of every collection to `dir` (one `.qdb` file each).
    /// Each image is taken under that collection's writer lock, so it is safe while the
    /// server is serving traffic. Collections that were closed are opened for the copy and
    /// closed again by the idle sweep.
    pub fn backup_to(&self, dir: &std::path::Path) -> ApiResult<usize> {
        std::fs::create_dir_all(dir)?;
        let all: Vec<CollectionInfo> = self.db.call_blocking(|c| {
            let mut stmt = c.prepare(SELECT_COLLECTION)?;
            let rows = stmt.query_map([], CollectionInfo::from_row)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })?;
        let mut n = 0;
        for info in all {
            let h = self.open_blocking(&info)?;
            let bytes = {
                let _w = h.writer.lock();
                h.db.read().to_bytes()?
            };
            let tmp = dir.join(format!("{}.qdb.tmp", info.id));
            std::fs::write(&tmp, &bytes)?;
            std::fs::rename(&tmp, dir.join(format!("{}.qdb", info.id)))?;
            n += 1;
        }
        Ok(n)
    }
}

pub fn encode_vector(v: &[f32]) -> String {
    use base64::Engine;
    let mut bytes = Vec::with_capacity(v.len() * 4);
    for x in v {
        bytes.extend_from_slice(&x.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn decode_vector(s: &str) -> Option<Vec<f32>> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(s).ok()?;
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let (chunks, _) = bytes.as_chunks::<4>();
    Some(chunks.iter().map(|c| f32::from_le_bytes(*c)).collect())
}

fn wal_path(p: &std::path::Path) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(".wal");
    PathBuf::from(s)
}

fn file_size(p: &std::path::Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

fn remove_files(p: &std::path::Path) {
    for f in [p.to_path_buf(), wal_path(p)] {
        if let Err(e) = std::fs::remove_file(&f)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!("could not remove {}: {e}", f.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vector_codec_round_trips() {
        let v = vec![1.0f32, -0.5, 3.25, f32::MIN_POSITIVE];
        assert_eq!(decode_vector(&encode_vector(&v)).unwrap(), v);
        assert!(decode_vector("not base64!").is_none());
    }
}
