//! Python bindings for Quanta (`import quanta`).

use std::path::PathBuf;
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use numpy::{PyArray1, PyReadonlyArray1, PyReadonlyArray2};
use pyo3::create_exception;
use pyo3::exceptions::{
    PyException, PyKeyError, PyOSError, PyRuntimeError, PyTypeError, PyValueError,
};
use pyo3::prelude::*;
use pyo3::types::{PyBool, PyBytes, PyDict, PyFloat, PyInt, PyList, PyString, PyTuple};
use quanta::{Config, Database, Error, Filter, HashEmbedder, SearchOptions, SearchResult};
use serde_json::{Map, Number, Value};

create_exception!(
    quanta,
    QuantaError,
    PyException,
    "Base class for Quanta errors."
);
create_exception!(
    quanta,
    CorruptedError,
    QuantaError,
    "The database file or log is damaged."
);
create_exception!(
    quanta,
    LockedError,
    QuantaError,
    "The database is open in another handle or process."
);
create_exception!(
    quanta,
    DuplicateIdError,
    QuantaError,
    "insert() was called with an existing id."
);

fn to_py_err(e: Error) -> PyErr {
    match e {
        Error::InvalidConfig(_)
        | Error::InvalidVector(_)
        | Error::InvalidId(_)
        | Error::InvalidFilter(_)
        | Error::InvalidMetadata(_)
        | Error::ConfigMismatch(_) => PyValueError::new_err(e.to_string()),
        Error::DuplicateId(_) => DuplicateIdError::new_err(e.to_string()),
        Error::Corrupted(_) | Error::UnsupportedVersion(_) => {
            CorruptedError::new_err(e.to_string())
        }
        Error::Locked(_) => LockedError::new_err(e.to_string()),
        Error::Io(io) => PyOSError::new_err(io.to_string()),
        other => QuantaError::new_err(other.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Python <-> JSON conversion (metadata, filters, configs)
// ---------------------------------------------------------------------------

fn py_to_json(obj: &Bound<'_, PyAny>) -> PyResult<Value> {
    if obj.is_none() {
        return Ok(Value::Null);
    }
    if let Ok(b) = obj.cast::<PyBool>() {
        return Ok(Value::Bool(b.is_true()));
    }
    if obj.is_instance_of::<PyInt>() {
        if let Ok(i) = obj.extract::<i64>() {
            return Ok(Value::from(i));
        }
        if let Ok(u) = obj.extract::<u64>() {
            return Ok(Value::from(u));
        }
        return Err(PyValueError::new_err(
            "integer is too large for metadata (must fit in 64 bits)",
        ));
    }
    if let Ok(f) = obj.cast::<PyFloat>() {
        return Number::from_f64(f.value())
            .map(Value::Number)
            .ok_or_else(|| PyValueError::new_err("NaN and infinity cannot be stored in metadata"));
    }
    if obj.is_instance_of::<PyString>() {
        return Ok(Value::String(obj.extract::<String>()?));
    }
    if let Ok(d) = obj.cast::<PyDict>() {
        let mut map = Map::new();
        for (k, v) in d.iter() {
            let key: String = k.extract().map_err(|_| {
                PyTypeError::new_err(format!(
                    "dictionary keys must be strings, got {}",
                    k.get_type()
                ))
            })?;
            map.insert(key, py_to_json(&v)?);
        }
        return Ok(Value::Object(map));
    }
    if obj.is_instance_of::<PyList>() || obj.is_instance_of::<PyTuple>() {
        let mut out = Vec::new();
        for item in obj.try_iter()? {
            out.push(py_to_json(&item?)?);
        }
        return Ok(Value::Array(out));
    }
    // numpy scalars (np.int64, np.float32, np.bool_, ...) convert via .item()
    if obj.hasattr("dtype")? && obj.hasattr("item")? {
        return py_to_json(&obj.call_method0("item")?);
    }
    Err(PyTypeError::new_err(format!(
        "cannot store a value of type {} (use dict, list, str, int, float, bool or None)",
        obj.get_type()
    )))
}

fn json_to_py<'py>(py: Python<'py>, v: &Value) -> PyResult<Bound<'py, PyAny>> {
    Ok(match v {
        Value::Null => py.None().into_bound(py),
        Value::Bool(b) => PyBool::new(py, *b).to_owned().into_any(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.into_pyobject(py)?.into_any()
            } else if let Some(u) = n.as_u64() {
                u.into_pyobject(py)?.into_any()
            } else {
                n.as_f64().unwrap_or(f64::NAN).into_pyobject(py)?.into_any()
            }
        }
        Value::String(s) => PyString::new(py, s).into_any(),
        Value::Array(items) => {
            let list = PyList::empty(py);
            for item in items {
                list.append(json_to_py(py, item)?)?;
            }
            list.into_any()
        }
        Value::Object(map) => {
            let dict = PyDict::new(py);
            for (k, item) in map {
                dict.set_item(k, json_to_py(py, item)?)?;
            }
            dict.into_any()
        }
    })
}

// ---------------------------------------------------------------------------
// Vector extraction: numpy float32 / float64 arrays or plain sequences
// ---------------------------------------------------------------------------

fn extract_vector(obj: &Bound<'_, PyAny>) -> PyResult<Vec<f32>> {
    if let Ok(a) = obj.extract::<PyReadonlyArray1<'_, f32>>() {
        return Ok(a.as_array().iter().copied().collect());
    }
    if let Ok(a) = obj.extract::<PyReadonlyArray1<'_, f64>>() {
        return Ok(a.as_array().iter().map(|&x| x as f32).collect());
    }
    if obj.is_instance_of::<PyString>() {
        return Err(PyTypeError::new_err(
            "vector must be a sequence of numbers, not a string",
        ));
    }
    obj.extract::<Vec<f32>>().map_err(|_| {
        PyTypeError::new_err("vector must be a 1-D numpy array or a sequence of numbers")
    })
}

/// Returns `(rows, flat row-major data)`.
fn extract_matrix(obj: &Bound<'_, PyAny>) -> PyResult<(usize, Vec<f32>)> {
    if let Ok(a) = obj.extract::<PyReadonlyArray2<'_, f32>>() {
        let v = a.as_array();
        return Ok((v.nrows(), v.iter().copied().collect()));
    }
    if let Ok(a) = obj.extract::<PyReadonlyArray2<'_, f64>>() {
        let v = a.as_array();
        return Ok((v.nrows(), v.iter().map(|&x| x as f32).collect()));
    }
    let rows: Vec<Vec<f32>> = obj.extract().map_err(|_| {
        PyTypeError::new_err("vectors must be a 2-D numpy array or a list of sequences")
    })?;
    let n = rows.len();
    Ok((n, rows.concat()))
}

// ---------------------------------------------------------------------------
// Configuration from keyword arguments
// ---------------------------------------------------------------------------

/// keyword -> (section, field) in the JSON config schema.
const OPTIONS: &[(&str, &str, &str)] = &[
    ("m", "hnsw", "m"),
    ("ef_construction", "hnsw", "ef_construction"),
    ("ef_search", "hnsw", "ef_search"),
    ("pq", "pq", "enabled"),
    ("pq_subspaces", "pq", "subspaces"),
    ("pq_centroids", "pq", "centroids"),
    ("pq_train_after", "pq", "train_after"),
    ("pq_sample_size", "pq", "sample_size"),
    ("pq_iterations", "pq", "iterations"),
    ("exact_threshold", "search", "exact_threshold"),
    ("rerank_factor", "search", "rerank_factor"),
    ("sync_every_write", "storage", "sync_every_write"),
    ("checkpoint_bytes", "storage", "checkpoint_bytes"),
    ("mmap", "storage", "mmap"),
    ("verify_checksums", "storage", "verify_checksums"),
    ("seed", "", "seed"),
];

/// Deep-merge `patch` into `base`.
fn merge(base: &mut Value, patch: Value) {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            for (k, v) in p {
                merge(b.entry(k).or_insert(Value::Null), v);
            }
        }
        (slot, v) => *slot = v,
    }
}

fn build_overrides(
    dim: Option<usize>,
    metric: Option<&str>,
    config: Option<&Bound<'_, PyDict>>,
    options: Option<&Bound<'_, PyDict>>,
) -> PyResult<Value> {
    let mut v = match config {
        Some(c) => py_to_json(c.as_any())?,
        None => Value::Object(Map::new()),
    };
    if let Some(d) = dim {
        merge(&mut v, serde_json::json!({ "dim": d }));
    }
    if let Some(m) = metric {
        merge(
            &mut v,
            serde_json::json!({ "metric": m.to_ascii_lowercase() }),
        );
    }
    if let Some(opts) = options {
        for (k, val) in opts.iter() {
            let key: String = k.extract()?;
            let Some(&(_, section, field)) = OPTIONS.iter().find(|(name, _, _)| *name == key)
            else {
                let valid: Vec<&str> = OPTIONS.iter().map(|o| o.0).collect();
                return Err(PyTypeError::new_err(format!(
                    "unexpected keyword argument '{key}'; valid options: {}",
                    valid.join(", ")
                )));
            };
            let value = py_to_json(&val)?;
            let patch = if section.is_empty() {
                serde_json::json!({ field: value })
            } else {
                serde_json::json!({ section: { field: value } })
            };
            merge(&mut v, patch);
        }
    }
    Ok(v)
}

fn parse_config(v: Value) -> PyResult<Config> {
    let c: Config = serde_json::from_value(v)
        .map_err(|e| PyValueError::new_err(format!("invalid configuration: {e}")))?;
    c.validate().map_err(to_py_err)?;
    Ok(c)
}

// ---------------------------------------------------------------------------
// Classes
// ---------------------------------------------------------------------------

/// One search hit.
#[pyclass(module = "quanta", name = "SearchResult", frozen, get_all)]
struct PySearchResult {
    /// The record's id.
    id: String,
    /// Distance to the query (smaller is closer).
    distance: f32,
    /// The record's metadata dict, or None.
    metadata: Py<PyAny>,
}

#[pymethods]
impl PySearchResult {
    fn __repr__(&self, py: Python<'_>) -> PyResult<String> {
        let id = PyString::new(py, &self.id).repr()?;
        let meta = self.metadata.bind(py).repr()?;
        Ok(format!(
            "SearchResult(id={id}, distance={:.4}, metadata={meta})",
            self.distance
        ))
    }

    /// Convert to a plain dict.
    fn to_dict<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let d = PyDict::new(py);
        d.set_item("id", &self.id)?;
        d.set_item("distance", self.distance)?;
        d.set_item("metadata", self.metadata.bind(py))?;
        Ok(d)
    }
}

fn results_to_py(py: Python<'_>, hits: Vec<SearchResult>) -> PyResult<Vec<PySearchResult>> {
    hits.into_iter()
        .map(|h| {
            let metadata = match &h.metadata {
                Some(m) => json_to_py(py, m)?.unbind(),
                None => py.None(),
            };
            Ok(PySearchResult {
                id: h.id,
                distance: h.distance,
                metadata,
            })
        })
        .collect()
}

/// An embedded vector database.
///
/// Database(path=None, dim=None, metric="cosine", *, config=None, **options)
///
/// * ``path=None`` keeps everything in memory (``dim`` required).
/// * A path that does not exist is created (``dim`` required).
/// * An existing path is opened; its stored settings are used, and
///   ``dim``/``metric``, if given, must match.
#[pyclass(module = "quanta", name = "Database")]
struct PyDatabase {
    inner: RwLock<Option<Database>>,
}

impl PyDatabase {
    fn read(&self) -> PyResult<RwLockReadGuard<'_, Option<Database>>> {
        let g = self
            .inner
            .read()
            .map_err(|_| PyRuntimeError::new_err("database lock poisoned"))?;
        if g.is_none() {
            return Err(QuantaError::new_err("database is closed"));
        }
        Ok(g)
    }

    fn write(&self) -> PyResult<RwLockWriteGuard<'_, Option<Database>>> {
        let g = self
            .inner
            .write()
            .map_err(|_| PyRuntimeError::new_err("database lock poisoned"))?;
        if g.is_none() {
            return Err(QuantaError::new_err("database is closed"));
        }
        Ok(g)
    }

    fn wrap(db: Database) -> Self {
        Self {
            inner: RwLock::new(Some(db)),
        }
    }
}

macro_rules! db {
    ($guard:expr) => {
        $guard.as_ref().expect("checked by read()")
    };
}
macro_rules! db_mut {
    ($guard:expr) => {
        $guard.as_mut().expect("checked by write()")
    };
}

#[pymethods]
impl PyDatabase {
    #[new]
    #[pyo3(signature = (path=None, dim=None, metric=None, *, config=None, **options))]
    fn new(
        py: Python<'_>,
        path: Option<PathBuf>,
        dim: Option<usize>,
        metric: Option<&str>,
        config: Option<&Bound<'_, PyDict>>,
        options: Option<&Bound<'_, PyDict>>,
    ) -> PyResult<Self> {
        let overrides = build_overrides(dim, metric, config, options)?;
        let has_overrides = overrides.as_object().is_some_and(|o| !o.is_empty());
        let db = match path {
            None => {
                if dim.is_none() && overrides.get("dim").is_none() {
                    return Err(PyValueError::new_err(
                        "dim is required for an in-memory database",
                    ));
                }
                Database::in_memory(parse_config(overrides)?).map_err(to_py_err)?
            }
            Some(p) if p.exists() => {
                let cfg = if has_overrides {
                    let stored = Database::stored_config(&p).map_err(to_py_err)?;
                    let mut merged = serde_json::to_value(&stored).expect("config serialises");
                    merge(&mut merged, overrides);
                    Some(parse_config(merged)?)
                } else {
                    None
                };
                py.detach(|| Database::open(&p, cfg)).map_err(to_py_err)?
            }
            Some(p) => {
                if dim.is_none() && overrides.get("dim").is_none() {
                    return Err(PyValueError::new_err(format!(
                        "{} does not exist; pass dim= to create it",
                        p.display()
                    )));
                }
                let cfg = parse_config(overrides)?;
                py.detach(|| Database::open(&p, Some(cfg)))
                    .map_err(to_py_err)?
            }
        };
        Ok(Self::wrap(db))
    }

    /// Insert or replace a record.
    #[pyo3(signature = (id, vector, metadata=None))]
    fn upsert(
        &self,
        id: &str,
        vector: &Bound<'_, PyAny>,
        metadata: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<()> {
        let v = extract_vector(vector)?;
        let meta = metadata.map(py_to_json).transpose()?;
        let mut g = self.write()?;
        db_mut!(g).upsert(id, &v, meta).map_err(to_py_err)
    }

    /// Insert a new record; raises DuplicateIdError if the id exists.
    #[pyo3(signature = (id, vector, metadata=None))]
    fn insert(
        &self,
        id: &str,
        vector: &Bound<'_, PyAny>,
        metadata: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<()> {
        let v = extract_vector(vector)?;
        let meta = metadata.map(py_to_json).transpose()?;
        let mut g = self.write()?;
        db_mut!(g).insert(id, &v, meta).map_err(to_py_err)
    }

    /// Insert or replace many records: ids (list of str), vectors (n x dim
    /// array) and optionally a list of metadata dicts.
    #[pyo3(signature = (ids, vectors, metadata=None))]
    fn upsert_batch(
        &self,
        py: Python<'_>,
        ids: Vec<String>,
        vectors: &Bound<'_, PyAny>,
        metadata: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<()> {
        let (rows, flat) = extract_matrix(vectors)?;
        if rows != ids.len() {
            return Err(PyValueError::new_err(format!(
                "got {} ids but {rows} vectors",
                ids.len()
            )));
        }
        let metas: Vec<Option<Value>> = match metadata {
            None => vec![None; rows],
            Some(m) if m.is_none() => vec![None; rows],
            Some(m) => {
                let list: Vec<Bound<'_, PyAny>> = m.extract()?;
                if list.len() != rows {
                    return Err(PyValueError::new_err(format!(
                        "got {} metadata entries for {rows} ids",
                        list.len()
                    )));
                }
                list.iter()
                    .map(|x| {
                        if x.is_none() {
                            Ok(None)
                        } else {
                            py_to_json(x).map(Some)
                        }
                    })
                    .collect::<PyResult<_>>()?
            }
        };
        let mut g = self.write()?;
        let db = db_mut!(g);
        let dim = db.config().dim;
        if rows > 0 && flat.len() != rows * dim {
            return Err(PyValueError::new_err(format!(
                "vectors must have {dim} columns"
            )));
        }
        py.detach(|| -> quanta::Result<()> {
            for ((id, v), m) in ids.iter().zip(flat.chunks_exact(dim.max(1))).zip(metas) {
                db.upsert(id, v, m)?;
            }
            Ok(())
        })
        .map_err(to_py_err)
    }

    /// Delete a record; returns False if it did not exist.
    fn delete(&self, id: &str) -> PyResult<bool> {
        let mut g = self.write()?;
        db_mut!(g).delete(id).map_err(to_py_err)
    }

    /// Return {"id", "vector" (numpy float32), "metadata"} or None.
    fn get<'py>(&self, py: Python<'py>, id: &str) -> PyResult<Option<Bound<'py, PyDict>>> {
        let g = self.read()?;
        let Some(rec) = db!(g).get(id) else {
            return Ok(None);
        };
        let d = PyDict::new(py);
        d.set_item("id", rec.id)?;
        d.set_item("vector", PyArray1::from_vec(py, rec.vector))?;
        d.set_item(
            "metadata",
            match &rec.metadata {
                Some(m) => json_to_py(py, m)?,
                None => py.None().into_bound(py),
            },
        )?;
        Ok(Some(d))
    }

    /// Find the k nearest records. ``filter`` is a dict such as
    /// ``{"year": {"$gte": 2020}}``.
    #[allow(clippy::too_many_arguments)] // mirrors the Python keyword arguments
    #[pyo3(signature = (query, k=10, *, filter=None, ef=None, exact=false, include_metadata=true))]
    fn search(
        &self,
        py: Python<'_>,
        query: &Bound<'_, PyAny>,
        k: usize,
        filter: Option<&Bound<'_, PyAny>>,
        ef: Option<usize>,
        exact: bool,
        include_metadata: bool,
    ) -> PyResult<Vec<PySearchResult>> {
        let q = extract_vector(query)?;
        let opts = search_options(k, filter, ef, exact, include_metadata)?;
        let g = self.read()?;
        let db = db!(g);
        let hits = py.detach(|| db.search(&q, &opts)).map_err(to_py_err)?;
        results_to_py(py, hits)
    }

    /// Search many queries (n x dim array) in parallel; returns a list of result lists.
    #[allow(clippy::too_many_arguments)] // mirrors the Python keyword arguments
    #[pyo3(signature = (queries, k=10, *, filter=None, ef=None, exact=false, include_metadata=true))]
    fn search_batch(
        &self,
        py: Python<'_>,
        queries: &Bound<'_, PyAny>,
        k: usize,
        filter: Option<&Bound<'_, PyAny>>,
        ef: Option<usize>,
        exact: bool,
        include_metadata: bool,
    ) -> PyResult<Vec<Vec<PySearchResult>>> {
        let (_, flat) = extract_matrix(queries)?;
        let opts = search_options(k, filter, ef, exact, include_metadata)?;
        let g = self.read()?;
        let db = db!(g);
        let all = py
            .detach(|| db.search_batch(&flat, &opts))
            .map_err(to_py_err)?;
        all.into_iter()
            .map(|hits| results_to_py(py, hits))
            .collect()
    }

    /// Train product quantization now (normally automatic).
    fn train_pq(&self, py: Python<'_>) -> PyResult<()> {
        let mut g = self.write()?;
        let db = db_mut!(g);
        py.detach(|| db.train_pq()).map_err(to_py_err)
    }

    /// Make all writes durable (fsync the write-ahead log).
    fn flush(&self) -> PyResult<()> {
        let mut g = self.write()?;
        db_mut!(g).flush().map_err(to_py_err)
    }

    /// Write a fresh snapshot and empty the write-ahead log.
    fn checkpoint(&self, py: Python<'_>) -> PyResult<()> {
        let mut g = self.write()?;
        let db = db_mut!(g);
        py.detach(|| db.checkpoint()).map_err(to_py_err)
    }

    /// Remove deleted records and rebuild the index.
    fn compact(&self, py: Python<'_>) -> PyResult<()> {
        let mut g = self.write()?;
        let db = db_mut!(g);
        py.detach(|| db.compact()).map_err(to_py_err)
    }

    /// Checkpoint (if file-backed) and release the database. Safe to call twice.
    fn close(&self, py: Python<'_>) -> PyResult<()> {
        let mut g = self
            .inner
            .write()
            .map_err(|_| PyRuntimeError::new_err("database lock poisoned"))?;
        if let Some(db) = g.take() {
            py.detach(|| db.close()).map_err(to_py_err)?;
        }
        Ok(())
    }

    /// Size and state information as a dict.
    fn stats<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
        let g = self.read()?;
        let v = serde_json::to_value(db!(g).stats()).expect("stats serialise");
        json_to_py(py, &v)
    }

    /// The active configuration as a dict.
    #[getter]
    fn config<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
        let g = self.read()?;
        let v = serde_json::to_value(db!(g).config()).expect("config serialises");
        json_to_py(py, &v)
    }

    /// Vector dimension.
    #[getter]
    fn dim(&self) -> PyResult<usize> {
        Ok(db!(self.read()?).config().dim)
    }

    /// Path of the database file, or None for in-memory databases.
    #[getter]
    fn path(&self) -> PyResult<Option<String>> {
        Ok(db!(self.read()?).path().map(|p| p.display().to_string()))
    }

    /// Whether product quantization has been trained.
    #[getter]
    fn pq_trained(&self) -> PyResult<bool> {
        Ok(db!(self.read()?).is_pq_trained())
    }

    /// Ids of all live records in insertion order.
    fn ids(&self) -> PyResult<Vec<String>> {
        Ok(db!(self.read()?).ids())
    }

    /// Serialise the whole database (same bytes as a .qdb file).
    fn to_bytes<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyBytes>> {
        let g = self.read()?;
        let db = db!(g);
        let bytes = py.detach(|| db.to_bytes()).map_err(to_py_err)?;
        Ok(PyBytes::new(py, &bytes))
    }

    /// Load an in-memory database from bytes produced by to_bytes() or a .qdb file.
    #[staticmethod]
    fn from_bytes(py: Python<'_>, data: &[u8]) -> PyResult<Self> {
        let db = py
            .detach(|| Database::from_bytes(data))
            .map_err(to_py_err)?;
        Ok(Self::wrap(db))
    }

    fn __len__(&self) -> PyResult<usize> {
        Ok(db!(self.read()?).len())
    }

    fn __contains__(&self, id: &str) -> PyResult<bool> {
        Ok(db!(self.read()?).contains(id))
    }

    fn __getitem__<'py>(&self, py: Python<'py>, id: &str) -> PyResult<Bound<'py, PyDict>> {
        self.get(py, id)?
            .ok_or_else(|| PyKeyError::new_err(id.to_string()))
    }

    fn __enter__(slf: Py<Self>) -> Py<Self> {
        slf
    }

    #[pyo3(signature = (*_args))]
    fn __exit__(&self, py: Python<'_>, _args: &Bound<'_, PyTuple>) -> PyResult<bool> {
        self.close(py)?;
        Ok(false)
    }

    fn __repr__(&self) -> String {
        match self.inner.read().ok().as_ref().and_then(|g| g.as_ref()) {
            Some(db) => format!(
                "Database(count={}, dim={}, metric='{}', path={})",
                db.len(),
                db.config().dim,
                db.config().metric.name(),
                db.path()
                    .map_or("None".to_string(), |p| format!("'{}'", p.display()))
            ),
            None => "Database(closed)".to_string(),
        }
    }
}

fn search_options(
    k: usize,
    filter: Option<&Bound<'_, PyAny>>,
    ef: Option<usize>,
    exact: bool,
    include_metadata: bool,
) -> PyResult<SearchOptions> {
    let mut opts = SearchOptions::new(k)
        .exact(exact)
        .include_metadata(include_metadata);
    if let Some(f) = filter {
        opts = opts.filter(Filter::parse(&py_to_json(f)?).map_err(to_py_err)?);
    }
    if let Some(ef) = ef {
        opts = opts.ef(ef);
    }
    Ok(opts)
}

/// Embed text with Quanta's built-in feature-hashing embedder (lexical
/// similarity, no model needed). Returns a unit-length float32 numpy array.
#[pyfunction]
#[pyo3(signature = (text, dim=512))]
fn embed_text<'py>(py: Python<'py>, text: &str, dim: usize) -> PyResult<Bound<'py, PyArray1<f32>>> {
    if dim == 0 {
        return Err(PyValueError::new_err("dim must be positive"));
    }
    Ok(PyArray1::from_vec(py, HashEmbedder::new(dim).embed(text)))
}

/// Name of the SIMD kernel used on this machine.
#[pyfunction]
fn simd_kernel() -> &'static str {
    quanta::distance::simd_kernel()
}

#[pymodule]
fn _quanta(m: &Bound<'_, PyModule>) -> PyResult<()> {
    let py = m.py();
    m.add_class::<PyDatabase>()?;
    m.add_class::<PySearchResult>()?;
    m.add_function(wrap_pyfunction!(embed_text, m)?)?;
    m.add_function(wrap_pyfunction!(simd_kernel, m)?)?;
    m.add("QuantaError", py.get_type::<QuantaError>())?;
    m.add("CorruptedError", py.get_type::<CorruptedError>())?;
    m.add("LockedError", py.get_type::<LockedError>())?;
    m.add("DuplicateIdError", py.get_type::<DuplicateIdError>())?;
    m.add("__version__", env!("CARGO_PKG_VERSION"))?;
    Ok(())
}
