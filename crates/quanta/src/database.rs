//! The [`Database`]: a collection of vectors with string ids and JSON metadata.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use crate::config::Config;
use crate::distance::{Metric, simd_kernel};
use crate::error::{Error, Result};
use crate::filter::Filter;
use crate::hnsw::Hnsw;
use crate::pq::{PqTrainParams, ProductQuantizer};
use crate::rng::Rng;
use crate::storage::format::{self, HEADER_LEN, Header, State, StateRef};
use crate::storage::vectors::VectorStore;
use crate::storage::wal::{Wal, WalOp};

/// Longest accepted id, in bytes.
pub const MAX_ID_LEN: usize = 4096;

/// Options for [`Database::search`].
#[derive(Clone, Debug)]
pub struct SearchOptions {
    /// Number of results to return.
    pub k: usize,
    /// Candidate list size; defaults to `config.hnsw.ef_search`. Raised to at least `k`.
    pub ef: Option<usize>,
    /// Only return records whose metadata matches.
    pub filter: Option<Filter>,
    /// Attach each result's metadata (default `true`).
    pub include_metadata: bool,
    /// Skip the index and compare against every vector (exact, slower on large sets).
    pub exact: bool,
}

impl SearchOptions {
    /// Top-`k` search with default settings.
    pub fn new(k: usize) -> Self {
        Self {
            k,
            ef: None,
            filter: None,
            include_metadata: true,
            exact: false,
        }
    }

    /// Restrict results with a metadata filter.
    pub fn filter(mut self, filter: Filter) -> Self {
        self.filter = Some(filter);
        self
    }

    /// Override the candidate list size.
    pub fn ef(mut self, ef: usize) -> Self {
        self.ef = Some(ef);
        self
    }

    /// Force an exhaustive search.
    pub fn exact(mut self, exact: bool) -> Self {
        self.exact = exact;
        self
    }

    /// Choose whether metadata is returned.
    pub fn include_metadata(mut self, yes: bool) -> Self {
        self.include_metadata = yes;
        self
    }
}

/// One search hit.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SearchResult {
    /// The record's id.
    pub id: String,
    /// Distance to the query (see [`Metric`] for its meaning); ascending order.
    pub distance: f32,
    /// The record's metadata, if any and if requested.
    pub metadata: Option<Value>,
}

/// A stored record.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Record {
    /// The record's id.
    pub id: String,
    /// The stored vector (unit length for the cosine metric).
    pub vector: Vec<f32>,
    /// The record's metadata.
    pub metadata: Option<Value>,
}

/// Size and state information, see [`Database::stats`].
#[derive(Clone, Debug, Serialize)]
pub struct Stats {
    /// Live records.
    pub count: usize,
    /// Deleted records still occupying space (reclaimed by `compact`).
    pub deleted: usize,
    /// Vector dimension.
    pub dim: usize,
    /// Distance metric.
    pub metric: Metric,
    /// Whether product quantization has been trained.
    pub pq_trained: bool,
    /// Bytes per compressed vector (0 when PQ is not trained).
    pub pq_code_bytes: usize,
    /// Compression ratio of PQ codes versus `f32` vectors (0 when not trained).
    pub compression_ratio: f32,
    /// SIMD kernel in use on this machine.
    pub simd: &'static str,
    /// Approximate RAM used by full vectors.
    pub vector_ram_bytes: usize,
    /// Bytes of full vectors served from the memory-mapped file.
    pub vector_mapped_bytes: usize,
    /// RAM used by PQ codes.
    pub code_bytes: usize,
    /// RAM used by the graph.
    pub graph_bytes: usize,
    /// Path of the database file, if file-backed.
    pub path: Option<String>,
    /// Size of the write-ahead log in bytes, if file-backed.
    pub wal_bytes: Option<u64>,
}

struct FileBacking {
    path: PathBuf,
    wal: Wal,
}

/// An embedded vector database.
///
/// Create one in memory with [`Database::in_memory`] or backed by a file with
/// [`Database::open`]. All methods take `&self` for reads and `&mut self` for
/// writes; wrap it in a `RwLock` to share between threads.
pub struct Database {
    config: Config,
    vectors: VectorStore,
    ids: Vec<String>,
    id_map: HashMap<String, u32>,
    metadata: Vec<Option<Value>>,
    deleted: Vec<bool>,
    deleted_count: usize,
    hnsw: Hnsw,
    pq: Option<ProductQuantizer>,
    codes: Vec<u8>,
    rng: Rng,
    seq: u64,
    file: Option<FileBacking>,
}

impl std::fmt::Debug for Database {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Database")
            .field("count", &self.len())
            .field("dim", &self.config.dim)
            .field("metric", &self.config.metric)
            .field("path", &self.file.as_ref().map(|f| &f.path))
            .finish()
    }
}

fn wal_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".wal");
    PathBuf::from(s)
}

fn tmp_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".tmp");
    PathBuf::from(s)
}

fn parse_metadata_object(v: Value) -> Result<Option<Value>> {
    match v {
        Value::Null => Ok(None),
        Value::Object(_) => Ok(Some(v)),
        other => Err(Error::InvalidMetadata(format!(
            "metadata must be a JSON object or null, got {other}"
        ))),
    }
}

impl Database {
    // ------------------------------------------------------------------
    // Construction
    // ------------------------------------------------------------------

    /// Create an empty database that lives only in memory.
    /// Use [`Database::to_bytes`] to persist it yourself (e.g. in a browser).
    pub fn in_memory(config: Config) -> Result<Self> {
        config.validate()?;
        Ok(Self {
            vectors: VectorStore::new(config.dim),
            ids: Vec::new(),
            id_map: HashMap::new(),
            metadata: Vec::new(),
            deleted: Vec::new(),
            deleted_count: 0,
            hnsw: Hnsw::new(config.hnsw.m, config.hnsw.ef_construction, config.seed),
            pq: None,
            codes: Vec::new(),
            rng: Rng::new(config.seed.wrapping_add(1)),
            seq: 0,
            file: None,
            config,
        })
    }

    /// Open the database stored at `path`, creating it if it does not exist.
    ///
    /// * Creating requires `config`.
    /// * Opening an existing file uses the stored configuration. If `config` is
    ///   given, its `dim` and `metric` must match the file; its `search` and
    ///   `storage` sections and `hnsw.ef_search` replace the stored ones.
    ///
    /// A companion `<path>.wal` file holds writes made since the last snapshot.
    /// The database is locked: a second `open` of the same path fails with
    /// [`Error::Locked`] until the first handle is dropped.
    pub fn open(path: impl AsRef<Path>, config: Option<Config>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let wal_file = wal_path(&path);
        let exists = path.exists();

        let mut db = if exists {
            let db = Self::load_file(&path, config.as_ref())?;
            if let Some(c) = &config {
                c.validate()?;
            }
            db
        } else {
            let config = config.ok_or_else(|| {
                Error::InvalidConfig(format!(
                    "{} does not exist; a config is required to create it",
                    path.display()
                ))
            })?;
            if wal_file.exists() {
                return Err(Error::Corrupted(format!(
                    "found {} without its database file; refusing to guess",
                    wal_file.display()
                )));
            }
            Self::in_memory(config)?
        };

        let (wal, ops) = Wal::open(&wal_file, db.config.storage.sync_every_write)?;
        db.file = Some(FileBacking { path, wal });
        if !exists {
            db.checkpoint()?;
        }

        // Replay writes made after the snapshot.
        let snapshot_seq = db.seq;
        for (seq, op) in ops {
            if seq <= snapshot_seq {
                continue;
            }
            db.apply(op)?;
            db.seq = seq;
        }
        Ok(db)
    }

    /// Read the configuration stored in a database file without opening it
    /// (no lock is taken and nothing but the header and config is read).
    pub fn stored_config(path: impl AsRef<Path>) -> Result<Config> {
        let path = path.as_ref();
        let mut file = File::open(path)?;
        let file_len = file.metadata()?.len();
        let mut hbuf = vec![0u8; HEADER_LEN];
        file.read_exact(&mut hbuf).map_err(|_| {
            Error::Corrupted(format!(
                "{} is too small to be a Quanta database",
                path.display()
            ))
        })?;
        let header = Header::decode(&hbuf, file_len)?;
        file.seek(SeekFrom::Start(header.state_offset))?;
        let mut len_buf = [0u8; 8];
        file.read_exact(&mut len_buf)?;
        let len = u64::from_le_bytes(len_buf);
        if len > header.state_len.saturating_sub(8) {
            return Err(Error::Corrupted(
                "stored config length is out of range".into(),
            ));
        }
        let mut prefix = len_buf.to_vec();
        prefix.resize(8 + len as usize, 0);
        file.read_exact(&mut prefix[8..])?;
        let json = format::decode_config_json(&prefix)?;
        let config: Config = serde_json::from_str(&json)
            .map_err(|e| Error::Corrupted(format!("stored config: {e}")))?;
        Ok(config)
    }

    /// Load a database from bytes produced by [`Database::to_bytes`] (or a database file).
    /// The result lives in memory.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        let (header, vectors, state) = format::read_snapshot_bytes(bytes, true)?;
        Self::from_parts(header, vectors, state, None)
    }

    fn load_file(path: &Path, override_cfg: Option<&Config>) -> Result<Self> {
        let mut file = File::open(path)?;
        let file_len = file.metadata()?.len();
        let mut hbuf = vec![0u8; HEADER_LEN];
        file.read_exact(&mut hbuf).map_err(|_| {
            Error::Corrupted(format!(
                "{} is too small to be a Quanta database",
                path.display()
            ))
        })?;
        let header = Header::decode(&hbuf, file_len)?;

        let mut state_bytes = vec![0u8; header.state_len as usize];
        file.seek(SeekFrom::Start(header.state_offset))?;
        file.read_exact(&mut state_bytes)?;
        // Checksums are always verified for the (small) state section.
        let state = format::decode_state(&state_bytes, &header, true)?;
        let stored: Config = serde_json::from_str(&state.config_json)
            .map_err(|e| Error::Corrupted(format!("stored config: {e}")))?;
        let storage_cfg = override_cfg.map_or(&stored.storage, |c| &c.storage);
        let vectors = Self::load_vectors(
            &mut file,
            &header,
            storage_cfg.mmap,
            storage_cfg.verify_checksums,
        )?;
        Self::from_parts(header, vectors, state, override_cfg)
    }

    #[allow(unused_variables)]
    fn load_vectors(
        file: &mut File,
        header: &Header,
        mmap: bool,
        verify: bool,
    ) -> Result<VectorStore> {
        #[cfg(feature = "mmap")]
        if mmap && cfg!(target_endian = "little") && header.rows > 0 {
            // SAFETY: the file is opened read-only by us; Quanta never modifies a
            // snapshot in place (new snapshots are written to a temp file and
            // renamed), so the mapped bytes do not change underneath us.
            let map = unsafe { memmap2::Mmap::map(&*file)? };
            let start = header.vec_offset as usize;
            if verify {
                let section = &map[start..start + header.vec_len as usize];
                if crc32fast::hash(section) != header.vec_crc {
                    return Err(Error::Corrupted("vector checksum mismatch".into()));
                }
            }
            return VectorStore::from_mmap(header.dim as usize, map, start, header.rows as usize);
        }
        let mut bytes = vec![0u8; header.vec_len as usize];
        file.seek(SeekFrom::Start(header.vec_offset))?;
        file.read_exact(&mut bytes)?;
        format::decode_vectors(&bytes, header, verify)
    }

    fn from_parts(
        header: Header,
        vectors: VectorStore,
        state: State,
        override_cfg: Option<&Config>,
    ) -> Result<Self> {
        let mut config: Config = serde_json::from_str(&state.config_json)
            .map_err(|e| Error::Corrupted(format!("stored config: {e}")))?;
        config
            .validate()
            .map_err(|e| Error::Corrupted(format!("stored config: {e}")))?;
        if let Some(o) = override_cfg {
            if o.dim != config.dim || o.metric != config.metric {
                return Err(Error::ConfigMismatch(format!(
                    "file has dim={} metric={}, but dim={} metric={} was requested",
                    config.dim,
                    config.metric.name(),
                    o.dim,
                    o.metric.name()
                )));
            }
            config.search = o.search.clone();
            config.storage = o.storage.clone();
            config.hnsw.ef_search = o.hnsw.ef_search;
        }

        let n = state.ids.len();
        let code_len = state.pq.as_ref().map_or(0, |p| p.code_size() * n);
        if header.dim as usize != config.dim
            || vectors.len() != n
            || state.metadata.len() != n
            || state.deleted.len() != n
            || state.hnsw.len() != n
            || state.codes.len() != code_len
        {
            return Err(Error::Corrupted(
                "sections disagree about the number of records".into(),
            ));
        }

        let mut metadata = Vec::with_capacity(n);
        for m in state.metadata {
            metadata.push(match m {
                Some(s) => Some(
                    serde_json::from_str(&s)
                        .map_err(|e| Error::Corrupted(format!("metadata: {e}")))?,
                ),
                None => None,
            });
        }
        let mut id_map = HashMap::with_capacity(n);
        let mut deleted_count = 0;
        for (i, id) in state.ids.iter().enumerate() {
            if state.deleted[i] {
                deleted_count += 1;
            } else if id_map.insert(id.clone(), i as u32).is_some() {
                return Err(Error::Corrupted(format!("duplicate live id {id:?}")));
            }
        }

        Ok(Self {
            config,
            vectors,
            ids: state.ids,
            id_map,
            metadata,
            deleted: state.deleted,
            deleted_count,
            hnsw: state.hnsw,
            pq: state.pq,
            codes: state.codes,
            rng: state.rng,
            seq: state.last_seq,
            file: None,
        })
    }

    // ------------------------------------------------------------------
    // Accessors
    // ------------------------------------------------------------------

    /// The active configuration.
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// Number of live records.
    pub fn len(&self) -> usize {
        self.id_map.len()
    }

    /// `true` when there are no live records.
    pub fn is_empty(&self) -> bool {
        self.id_map.is_empty()
    }

    /// `true` if a record with this id exists.
    pub fn contains(&self, id: &str) -> bool {
        self.id_map.contains_key(id)
    }

    /// Fetch a record by id.
    pub fn get(&self, id: &str) -> Option<Record> {
        let &i = self.id_map.get(id)?;
        Some(Record {
            id: id.to_string(),
            vector: self.vectors.get(i).to_vec(),
            metadata: self.metadata[i as usize].clone(),
        })
    }

    /// Ids of all live records, in insertion order.
    pub fn ids(&self) -> Vec<String> {
        (0..self.ids.len())
            .filter(|&i| !self.deleted[i])
            .map(|i| self.ids[i].clone())
            .collect()
    }

    /// `true` once product quantization has been trained.
    pub fn is_pq_trained(&self) -> bool {
        self.pq.is_some()
    }

    /// Path of the backing file, if any.
    pub fn path(&self) -> Option<&Path> {
        self.file.as_ref().map(|f| f.path.as_path())
    }

    /// Size and state information.
    pub fn stats(&self) -> Stats {
        let code_bytes = self.pq.as_ref().map_or(0, |p| p.code_size());
        Stats {
            count: self.len(),
            deleted: self.deleted_count,
            dim: self.config.dim,
            metric: self.config.metric,
            pq_trained: self.pq.is_some(),
            pq_code_bytes: code_bytes,
            compression_ratio: if code_bytes == 0 {
                0.0
            } else {
                (self.config.dim * 4) as f32 / code_bytes as f32
            },
            simd: simd_kernel(),
            vector_ram_bytes: self.vectors.ram_bytes(),
            vector_mapped_bytes: self.vectors.mapped_bytes(),
            code_bytes: self.codes.capacity(),
            graph_bytes: self.hnsw.memory_bytes(),
            path: self.file.as_ref().map(|f| f.path.display().to_string()),
            wal_bytes: self.file.as_ref().map(|f| f.wal.len()),
        }
    }

    // ------------------------------------------------------------------
    // Writes
    // ------------------------------------------------------------------

    /// Insert or replace a record. `metadata` must be a JSON object or `None`.
    pub fn upsert(&mut self, id: &str, vector: &[f32], metadata: Option<Value>) -> Result<()> {
        self.validate_id(id)?;
        self.config.metric.prepare(vector, self.config.dim)?;
        let metadata = match metadata {
            Some(v) => parse_metadata_object(v)?,
            None => None,
        };
        let meta_json = metadata.as_ref().map(|m| m.to_string());
        self.log(WalOp::Upsert {
            id: id.to_string(),
            vector: vector.to_vec(),
            metadata: meta_json,
        })?;
        self.apply_upsert(id.to_string(), vector, metadata)?;
        self.after_write()
    }

    /// Insert a new record; fails with [`Error::DuplicateId`] if the id exists.
    pub fn insert(&mut self, id: &str, vector: &[f32], metadata: Option<Value>) -> Result<()> {
        if self.contains(id) {
            return Err(Error::DuplicateId(id.to_string()));
        }
        self.upsert(id, vector, metadata)
    }

    /// Delete a record. Returns `false` if it did not exist.
    pub fn delete(&mut self, id: &str) -> Result<bool> {
        if !self.contains(id) {
            return Ok(false);
        }
        self.log(WalOp::Delete { id: id.to_string() })?;
        self.apply_delete(id);
        self.after_write()?;
        Ok(true)
    }

    /// Train product quantization now, on the vectors stored so far.
    ///
    /// Normally training happens automatically after `pq.train_after` inserts.
    /// Calling this again re-trains (useful after the data distribution changed).
    pub fn train_pq(&mut self) -> Result<()> {
        if !self.config.pq.enabled {
            return Err(Error::InvalidConfig(
                "product quantization is disabled (pq.enabled = false)".into(),
            ));
        }
        if self.len() < 2 {
            return Err(Error::InvalidConfig(
                "need at least 2 records to train product quantization".into(),
            ));
        }
        self.log(WalOp::TrainPq)?;
        self.apply_train_pq()?;
        self.after_write()
    }

    /// Make every write so far durable (`fsync` of the write-ahead log).
    /// No-op for in-memory databases.
    pub fn flush(&mut self) -> Result<()> {
        if let Some(f) = &mut self.file {
            f.wal.sync()?;
        }
        Ok(())
    }

    /// Write a fresh snapshot and empty the write-ahead log.
    /// Afterwards all vectors are served from the memory-mapped file.
    /// No-op for in-memory databases.
    pub fn checkpoint(&mut self) -> Result<()> {
        let Some(path) = self.file.as_ref().map(|f| f.path.clone()) else {
            return Ok(());
        };
        let tmp = tmp_path(&path);
        {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp)?;
            let mut w = BufWriter::new(file);
            format::write_snapshot(&mut w, self.config.dim, &self.vectors, &self.state())?;
            let file = w.into_inner().map_err(|e| e.into_error())?;
            file.sync_all()?;
        }

        // A memory-mapped file must be released before it can be replaced
        // (Windows refuses to rename over a mapped file).
        let was_mapped = self.vectors.is_mapped();
        let old_vectors = if was_mapped {
            Some(std::mem::replace(
                &mut self.vectors,
                VectorStore::new(self.config.dim),
            ))
        } else {
            None
        };
        drop(old_vectors);
        let renamed = std::fs::rename(&tmp, &path);
        if was_mapped || renamed.is_err() {
            // Re-map from whichever file now holds the complete snapshot.
            let source = if renamed.is_ok() { &path } else { &tmp };
            let mut f = File::open(source)?;
            let len = f.metadata()?.len();
            let mut hbuf = vec![0u8; HEADER_LEN];
            f.read_exact(&mut hbuf)?;
            let header = Header::decode(&hbuf, len)?;
            self.vectors = Self::load_vectors(&mut f, &header, self.config.storage.mmap, false)?;
        } else if self.config.storage.mmap {
            // First checkpoint of in-RAM vectors: move them onto the mapped file to free RAM.
            let mut f = File::open(&path)?;
            let len = f.metadata()?.len();
            let mut hbuf = vec![0u8; HEADER_LEN];
            f.read_exact(&mut hbuf)?;
            let header = Header::decode(&hbuf, len)?;
            self.vectors = Self::load_vectors(&mut f, &header, true, false)?;
        }
        renamed?;
        sync_parent_dir(&path);
        if let Some(f) = &mut self.file {
            f.wal.reset()?;
        }
        Ok(())
    }

    /// Permanently remove deleted records and rebuild the index.
    /// Writes a new snapshot when file-backed.
    pub fn compact(&mut self) -> Result<()> {
        let live: Vec<u32> = (0..self.ids.len() as u32)
            .filter(|&i| !self.deleted[i as usize])
            .collect();
        let dim = self.config.dim;
        let mut vectors = VectorStore::new(dim);
        let mut ids = Vec::with_capacity(live.len());
        let mut metadata = Vec::with_capacity(live.len());
        let mut codes = Vec::new();
        let code_size = self.pq.as_ref().map_or(0, |p| p.code_size());
        for &i in &live {
            vectors.push(self.vectors.get(i));
            ids.push(self.ids[i as usize].clone());
            metadata.push(self.metadata[i as usize].take());
            if code_size > 0 {
                codes.extend_from_slice(
                    &self.codes[i as usize * code_size..(i as usize + 1) * code_size],
                );
            }
        }
        let mut hnsw = Hnsw::new(
            self.config.hnsw.m,
            self.config.hnsw.ef_construction,
            self.config.seed,
        );
        let metric = self.config.metric;
        for node in 0..vectors.len() as u32 {
            let v = vectors.get(node);
            hnsw.insert(
                node,
                |x| metric.distance(v, vectors.get(x)),
                |a, b| metric.distance(vectors.get(a), vectors.get(b)),
            );
        }
        self.id_map = ids
            .iter()
            .enumerate()
            .map(|(i, id)| (id.clone(), i as u32))
            .collect();
        self.deleted = vec![false; ids.len()];
        self.deleted_count = 0;
        self.vectors = vectors;
        self.ids = ids;
        self.metadata = metadata;
        self.codes = codes;
        self.hnsw = hnsw;
        self.checkpoint()
    }

    /// Checkpoint and close a file-backed database. Dropping it also works:
    /// unflushed writes are then recovered from the log on next open.
    pub fn close(mut self) -> Result<()> {
        self.checkpoint()
    }

    /// Serialise the whole database (same format as the file).
    pub fn to_bytes(&self) -> Result<Vec<u8>> {
        let mut cur = Cursor::new(Vec::new());
        format::write_snapshot(&mut cur, self.config.dim, &self.vectors, &self.state())?;
        Ok(cur.into_inner())
    }

    // ------------------------------------------------------------------
    // Search
    // ------------------------------------------------------------------

    /// Find the records nearest to `query`.
    pub fn search(&self, query: &[f32], opts: &SearchOptions) -> Result<Vec<SearchResult>> {
        let q = self.config.metric.prepare(query, self.config.dim)?;
        Ok(self.search_prepared(&q, opts))
    }

    /// Run many searches (row-major `queries`, `n × dim`), in parallel when the
    /// `parallel` feature is enabled.
    pub fn search_batch(
        &self,
        queries: &[f32],
        opts: &SearchOptions,
    ) -> Result<Vec<Vec<SearchResult>>> {
        let dim = self.config.dim;
        if !queries.len().is_multiple_of(dim) {
            return Err(Error::InvalidVector(format!(
                "batch length {} is not a multiple of dim {dim}",
                queries.len()
            )));
        }
        let prepared = queries
            .chunks_exact(dim)
            .map(|q| self.config.metric.prepare(q, dim))
            .collect::<Result<Vec<_>>>()?;
        #[cfg(feature = "parallel")]
        {
            use rayon::prelude::*;
            Ok(prepared
                .par_iter()
                .map(|q| self.search_prepared(q, opts))
                .collect())
        }
        #[cfg(not(feature = "parallel"))]
        {
            Ok(prepared
                .iter()
                .map(|q| self.search_prepared(q, opts))
                .collect())
        }
    }

    fn search_prepared(&self, q: &[f32], opts: &SearchOptions) -> Vec<SearchResult> {
        let k = opts.k;
        if k == 0 || self.is_empty() {
            return Vec::new();
        }
        let filter = opts.filter.as_ref().filter(|f| !f.is_all());
        let accept = |i: u32| {
            !self.deleted[i as usize]
                && filter.is_none_or(|f| f.matches(self.metadata[i as usize].as_ref()))
        };

        let threshold = self.config.search.exact_threshold.max(k);
        let total = self.ids.len();
        let exact_candidates: Option<Vec<u32>> = if opts.exact || self.len() <= threshold {
            Some((0..total as u32).filter(|&i| accept(i)).collect())
        } else if filter.is_some() {
            // Few matches -> scanning them exactly is faster and has perfect recall.
            let mut matches = Vec::new();
            for i in 0..total as u32 {
                if accept(i) {
                    matches.push(i);
                    if matches.len() > threshold {
                        break;
                    }
                }
            }
            (matches.len() <= threshold).then_some(matches)
        } else {
            None
        };

        let hits = match exact_candidates {
            Some(c) => self.exact_top_k(q, &c, k),
            None => self.graph_top_k(q, k, opts.ef, &accept),
        };
        hits.into_iter()
            .map(|(d, i)| SearchResult {
                id: self.ids[i as usize].clone(),
                distance: self.config.metric.finalize(d),
                metadata: if opts.include_metadata {
                    self.metadata[i as usize].clone()
                } else {
                    None
                },
            })
            .collect()
    }

    fn exact_top_k(&self, q: &[f32], candidates: &[u32], k: usize) -> Vec<(f32, u32)> {
        let metric = self.config.metric;
        let mut scored: Vec<(f32, u32)> = candidates
            .iter()
            .map(|&i| (metric.distance(q, self.vectors.get(i)), i))
            .collect();
        if scored.len() > k {
            scored.select_nth_unstable_by(k - 1, |a, b| a.0.total_cmp(&b.0));
            scored.truncate(k);
        }
        scored.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        scored
    }

    fn graph_top_k(
        &self,
        q: &[f32],
        k: usize,
        ef: Option<usize>,
        accept: &dyn Fn(u32) -> bool,
    ) -> Vec<(f32, u32)> {
        let metric = self.config.metric;
        let ef = ef.unwrap_or(self.config.hnsw.ef_search).max(k);
        let rerank = self.config.search.rerank_factor;
        match &self.pq {
            Some(pq) => {
                let table = pq.distance_table(q);
                let m = pq.code_size();
                let codes = &self.codes;
                // Walk the graph on compressed codes, then re-rank every candidate
                // with full-precision vectors (read from the memory map).
                let pool = if rerank > 0 {
                    k.saturating_mul(rerank).max(k)
                } else {
                    k
                };
                let mut hits = self.hnsw.search(
                    |x| table.distance(&codes[x as usize * m..(x as usize + 1) * m]),
                    ef.max(pool),
                    Some(accept),
                );
                if rerank > 0 {
                    for h in &mut hits {
                        h.0 = metric.distance(q, self.vectors.get(h.1));
                    }
                    hits.sort_by(|a, b| a.0.total_cmp(&b.0));
                }
                hits.truncate(k);
                hits
            }
            None => {
                let mut hits = self.hnsw.search(
                    |x| metric.distance(q, self.vectors.get(x)),
                    ef,
                    Some(accept),
                );
                hits.truncate(k);
                hits
            }
        }
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    fn validate_id(&self, id: &str) -> Result<()> {
        if id.is_empty() {
            return Err(Error::InvalidVector("id must not be empty".into()));
        }
        if id.len() > MAX_ID_LEN {
            return Err(Error::InvalidVector(format!(
                "id longer than {MAX_ID_LEN} bytes"
            )));
        }
        if self.ids.len() >= u32::MAX as usize - 1 {
            return Err(Error::Unsupported(
                "database is full (4 billion records)".into(),
            ));
        }
        Ok(())
    }

    fn log(&mut self, op: WalOp) -> Result<()> {
        self.seq += 1;
        if let Some(f) = &mut self.file
            && let Err(e) = f.wal.append(self.seq, &op)
        {
            self.seq -= 1;
            return Err(e);
        }
        Ok(())
    }

    fn after_write(&mut self) -> Result<()> {
        let over = self
            .file
            .as_ref()
            .is_some_and(|f| f.wal.len() > self.config.storage.checkpoint_bytes);
        if over { self.checkpoint() } else { Ok(()) }
    }

    fn apply(&mut self, op: WalOp) -> Result<()> {
        match op {
            WalOp::Upsert {
                id,
                vector,
                metadata,
            } => {
                let metadata = match metadata {
                    Some(s) => parse_metadata_object(
                        serde_json::from_str(&s)
                            .map_err(|e| Error::Corrupted(format!("log metadata: {e}")))?,
                    )?,
                    None => None,
                };
                self.apply_upsert(id, &vector, metadata)
            }
            WalOp::Delete { id } => {
                self.apply_delete(&id);
                Ok(())
            }
            WalOp::TrainPq => self.apply_train_pq(),
        }
    }

    fn apply_upsert(&mut self, id: String, vector: &[f32], metadata: Option<Value>) -> Result<()> {
        let prepared = self.config.metric.prepare(vector, self.config.dim)?;
        if let Some(&old) = self.id_map.get(&id) {
            self.mark_deleted(old);
        }
        let node = self.ids.len() as u32;
        self.vectors.push(&prepared);
        self.ids.push(id.clone());
        self.metadata.push(metadata);
        self.deleted.push(false);
        if let Some(pq) = &self.pq {
            pq.encode_into(&prepared, &mut self.codes);
        }
        let metric = self.config.metric;
        let vectors = &self.vectors;
        let new_vec = vectors.get(node);
        self.hnsw.insert(
            node,
            |x| metric.distance(new_vec, vectors.get(x)),
            |a, b| metric.distance(vectors.get(a), vectors.get(b)),
        );
        self.id_map.insert(id, node);

        if self.config.pq.enabled && self.pq.is_none() && self.len() >= self.config.pq.train_after {
            self.apply_train_pq()?;
        }
        Ok(())
    }

    fn apply_delete(&mut self, id: &str) {
        if let Some(i) = self.id_map.remove(id) {
            self.mark_deleted(i);
        }
    }

    fn mark_deleted(&mut self, i: u32) {
        let slot = &mut self.deleted[i as usize];
        if !*slot {
            *slot = true;
            self.deleted_count += 1;
            self.metadata[i as usize] = None;
        }
    }

    fn apply_train_pq(&mut self) -> Result<()> {
        let dim = self.config.dim;
        let mut live: Vec<u32> = (0..self.ids.len() as u32)
            .filter(|&i| !self.deleted[i as usize])
            .collect();
        if live.len() < 2 {
            return Err(Error::InvalidConfig(
                "need at least 2 records to train product quantization".into(),
            ));
        }
        self.rng.shuffle(&mut live);
        live.truncate(self.config.pq.sample_size);
        let mut sample = Vec::with_capacity(live.len() * dim);
        for &i in &live {
            sample.extend_from_slice(self.vectors.get(i));
        }
        let params = PqTrainParams {
            subspaces: self.config.pq_subspaces(),
            centroids: self.config.pq.centroids,
            iterations: self.config.pq.iterations,
            seed: self.rng.next_u64(),
        };
        let pq = ProductQuantizer::train(&sample, dim, self.config.metric, &params)?;
        let m = pq.code_size();
        let n = self.ids.len();
        let mut codes = vec![0u8; n * m];
        let vectors = &self.vectors;
        let encode_row = |(i, out): (usize, &mut [u8])| {
            let mut buf = Vec::with_capacity(m);
            pq.encode_into(vectors.get(i as u32), &mut buf);
            out.copy_from_slice(&buf);
        };
        #[cfg(feature = "parallel")]
        {
            use rayon::prelude::*;
            codes.par_chunks_mut(m).enumerate().for_each(encode_row);
        }
        #[cfg(not(feature = "parallel"))]
        codes.chunks_mut(m).enumerate().for_each(encode_row);
        self.codes = codes;
        self.pq = Some(pq);
        Ok(())
    }

    /// Borrowing view of everything except vectors, for writing snapshots
    /// without copying the index.
    fn state(&self) -> StateRef<'_> {
        StateRef {
            config_json: self.config.to_json(),
            ids: &self.ids,
            metadata: self
                .metadata
                .iter()
                .map(|m| m.as_ref().map(|v| v.to_string()))
                .collect(),
            deleted: &self.deleted,
            hnsw: &self.hnsw,
            pq: &self.pq,
            codes: &self.codes,
            last_seq: self.seq,
            rng: &self.rng,
        }
    }
}

fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        let dir = if dir.as_os_str().is_empty() {
            Path::new(".")
        } else {
            dir
        };
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}
