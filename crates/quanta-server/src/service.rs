//! Operations shared by the public API (`/v1`) and the Console API (`/api`).

use crate::config::valid_name;
use crate::embed::{EmbeddingSpec, Purpose};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::store::{CollectionInfo, Handle, Hit, IndexOptions, NewRecord};
use crate::telemetry::metric;
use quanta::{Filter, Metric, SearchOptions};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateCollection {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Embedding provider name, `"default"`, or `"none"` to bring your own vectors.
    #[serde(default)]
    pub embedding: Option<String>,
    /// Required with `embedding: "none"`; otherwise taken from the provider.
    #[serde(default)]
    pub dimension: Option<usize>,
    /// `cosine` (default), `dot` or `l2`.
    #[serde(default)]
    pub metric: Option<String>,
    #[serde(default)]
    pub index: IndexOptions,
}

#[derive(Serialize)]
pub struct CollectionView {
    #[serde(flatten)]
    pub info: CollectionInfo,
    pub storage_bytes: u64,
    pub compression: Option<CompressionView>,
    pub index: IndexView,
}

#[derive(Serialize)]
pub struct CompressionView {
    pub trained: bool,
    pub bytes_per_vector: usize,
    pub ratio: f32,
    pub trains_at: usize,
}

#[derive(Serialize)]
pub struct IndexView {
    pub m: usize,
    pub ef_construction: usize,
    pub ef_search: usize,
}

pub async fn create_collection(
    state: &AppState,
    project_id: &str,
    req: CreateCollection,
) -> ApiResult<CollectionInfo> {
    if !valid_name(&req.name) {
        return Err(ApiError::bad_request(
            "collection names use 1-64 lowercase letters, digits, '-' or '_' and start with a letter or digit",
        ));
    }
    if req.description.len() > 500 {
        return Err(ApiError::bad_request(
            "description must be at most 500 characters",
        ));
    }
    let metric = match req.metric.as_deref() {
        None => Metric::Cosine,
        Some(m) => Metric::parse(m).map_err(ApiError::from)?,
    };
    let (spec, dim): (Option<EmbeddingSpec>, usize) = match req.embedding.as_deref() {
        Some("none") => {
            let d = req.dimension.ok_or_else(|| {
                ApiError::bad_request("`dimension` is required when `embedding` is \"none\"")
            })?;
            (None, d)
        }
        other => {
            let name = other.unwrap_or("default");
            if other.is_none() && req.dimension.is_some() {
                return Err(ApiError::bad_request(
                    "set `embedding` to \"none\" to store your own vectors of a chosen dimension",
                ));
            }
            let p = state.embedder.get(name).ok_or_else(|| {
                ApiError::bad_request(format!("unknown embedding provider {name:?}"))
            })?;
            let spec = p.spec();
            if let Some(d) = req.dimension
                && d != spec.dimensions
            {
                return Err(ApiError::bad_request(format!(
                    "provider {:?} produces {} dimensions, not {d}",
                    spec.provider, spec.dimensions
                )));
            }
            let d = spec.dimensions;
            (Some(spec), d)
        }
    };
    if dim == 0 || dim > state.cfg.limits.max_dimension {
        return Err(ApiError::bad_request(format!(
            "dimension must be between 1 and {}",
            state.cfg.limits.max_dimension
        )));
    }
    state
        .store
        .create(
            project_id,
            &req.name,
            &req.description,
            dim,
            metric,
            spec,
            &req.index,
        )
        .await
}

pub async fn view(state: &AppState, info: CollectionInfo) -> ApiResult<CollectionView> {
    let handle = state.store.handle(&info).await?;
    let stats = handle.stats();
    let cfg = &info.config;
    let storage_bytes = state.store.collection_bytes(&info.id);
    Ok(CollectionView {
        compression: cfg.pq.enabled.then_some(CompressionView {
            trained: stats.pq_trained,
            bytes_per_vector: stats.pq_code_bytes,
            ratio: stats.compression_ratio,
            trains_at: cfg.pq.train_after,
        }),
        index: IndexView {
            m: cfg.hnsw.m,
            ef_construction: cfg.hnsw.ef_construction,
            ef_search: cfg.hnsw.ef_search,
        },
        info: CollectionInfo {
            record_count: stats.count as u64,
            seq: handle.seq(),
            ..info
        },
        storage_bytes,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordInput {
    pub id: String,
    #[serde(default)]
    pub vector: Option<Vec<f32>>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpsertRequest {
    pub records: Vec<RecordInput>,
    /// Store `text` in the record's metadata under `"text"` (default true).
    #[serde(default)]
    pub store_text: Option<bool>,
}

#[derive(Serialize)]
pub struct WriteResult {
    pub upserted: usize,
    pub seq: u64,
}

/// Embed text records and write the batch.
pub async fn upsert(
    state: &AppState,
    info: &CollectionInfo,
    req: UpsertRequest,
) -> ApiResult<WriteResult> {
    let limits = &state.cfg.limits;
    if req.records.is_empty() {
        return Err(ApiError::bad_request("`records` must not be empty"));
    }
    if req.records.len() > limits.max_batch_records {
        return Err(ApiError::limit(format!(
            "at most {} records per request",
            limits.max_batch_records
        )));
    }
    check_storage(state, &info.project_id).await?;
    let store_text = req.store_text.unwrap_or(true);
    let mut texts = Vec::new();
    let mut text_slots = Vec::new();
    let mut records = Vec::with_capacity(req.records.len());
    for (i, r) in req.records.into_iter().enumerate() {
        let mut metadata = r.metadata;
        let vector = match (r.vector, r.text) {
            (Some(_), Some(_)) => {
                return Err(ApiError::bad_request(format!(
                    "record {i}: give either `vector` or `text`, not both"
                )));
            }
            (Some(v), None) => v,
            (None, Some(t)) => {
                if info.embedding.is_none() {
                    return Err(ApiError::bad_request(format!(
                        "record {i}: this collection stores your own vectors (no embedding model); send `vector`"
                    )));
                }
                if t.trim().is_empty() {
                    return Err(ApiError::bad_request(format!(
                        "record {i}: `text` is empty"
                    )));
                }
                if t.len() > limits.max_text_bytes {
                    return Err(ApiError::limit(format!(
                        "record {i}: text is longer than {} bytes",
                        limits.max_text_bytes
                    )));
                }
                if store_text {
                    match &mut metadata {
                        None | Some(Value::Null) => {
                            metadata = Some(serde_json::json!({ "text": t }));
                        }
                        Some(Value::Object(map)) => {
                            map.entry("text")
                                .or_insert_with(|| Value::String(t.clone()));
                        }
                        Some(_) => {}
                    }
                }
                texts.push(t);
                text_slots.push(i);
                Vec::new()
            }
            (None, None) => {
                return Err(ApiError::bad_request(format!(
                    "record {i}: each record needs `vector` or `text`"
                )));
            }
        };
        records.push(NewRecord {
            id: r.id,
            vector,
            metadata,
        });
    }
    if !texts.is_empty() {
        let spec = info.embedding.as_ref().expect("checked above");
        let provider = state.embedder.for_spec(spec)?;
        let vectors = state
            .embedder
            .embed(&provider, &texts, Purpose::Document)
            .await?;
        state
            .usage
            .add(&info.project_id, metric::EMBEDDINGS, texts.len() as i64);
        for (slot, v) in text_slots.into_iter().zip(vectors) {
            if v.iter().all(|x| *x == 0.0) {
                return Err(ApiError::bad_request(format!(
                    "record {slot} ({:?}): the text has no searchable words (very short or only common words like \"the\")",
                    records[slot].id
                )));
            }
            records[slot].vector = v;
        }
    }
    let n = records.len();
    let handle = state.store.handle(info).await?;
    let store = state.store.clone();
    let seq =
        tokio::task::spawn_blocking(move || store.upsert_blocking(&handle, records)).await??;
    state
        .usage
        .add(&info.project_id, metric::RECORDS_WRITTEN, n as i64);
    state
        .metrics
        .inc("quanta_records_written_total", &[], n as f64);
    Ok(WriteResult { upserted: n, seq })
}

pub async fn delete_records(
    state: &AppState,
    info: &CollectionInfo,
    ids: Vec<String>,
) -> ApiResult<(usize, u64)> {
    if ids.len() > state.cfg.limits.max_batch_records {
        return Err(ApiError::limit(format!(
            "at most {} ids per request",
            state.cfg.limits.max_batch_records
        )));
    }
    let handle = state.store.handle(info).await?;
    let store = state.store.clone();
    let (n, seq) =
        tokio::task::spawn_blocking(move || store.delete_blocking(&handle, &ids)).await??;
    state
        .usage
        .add(&info.project_id, metric::RECORDS_DELETED, n as i64);
    Ok((n, seq))
}

async fn check_storage(state: &AppState, project_id: &str) -> ApiResult<()> {
    let used = state.store.project_storage_bytes(project_id).await?;
    let max = state.cfg.limits.max_storage_bytes_per_project;
    if used >= max {
        return Err(ApiError::limit(format!(
            "this project uses {} of its {} storage limit",
            human_bytes(used),
            human_bytes(max)
        )));
    }
    Ok(())
}

pub fn human_bytes(b: u64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut v = b as f64;
    let mut u = 0;
    while v >= 1024.0 && u < units.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 {
        format!("{b} B")
    } else {
        format!("{v:.1} {}", units[u])
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchRequest {
    #[serde(default)]
    pub vector: Option<Vec<f32>>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default = "default_k")]
    pub k: usize,
    #[serde(default)]
    pub filter: Option<Value>,
    #[serde(default)]
    pub ef: Option<usize>,
    #[serde(default)]
    pub exact: Option<bool>,
    #[serde(default = "yes")]
    pub include_metadata: bool,
    #[serde(default)]
    pub include_vectors: bool,
}

fn default_k() -> usize {
    10
}
fn yes() -> bool {
    true
}

#[derive(Serialize)]
pub struct SearchResponse {
    pub results: Vec<Hit>,
    pub took_ms: f64,
}

pub async fn search(
    state: &AppState,
    info: &CollectionInfo,
    req: SearchRequest,
) -> ApiResult<SearchResponse> {
    let started = std::time::Instant::now();
    if req.k == 0 || req.k > state.cfg.limits.max_k {
        return Err(ApiError::bad_request(format!(
            "k must be between 1 and {}",
            state.cfg.limits.max_k
        )));
    }
    if let Some(ef) = req.ef
        && (ef == 0 || ef > 10_000)
    {
        return Err(ApiError::bad_request("ef must be between 1 and 10000"));
    }
    let vector = query_vector(state, info, req.vector, req.text).await?;
    // A query made only of common words embeds to nothing: it matches nothing.
    if vector.iter().all(|x| *x == 0.0) && info.metric == "cosine" {
        state.usage.add(&info.project_id, metric::SEARCHES, 1);
        return Ok(SearchResponse {
            results: Vec::new(),
            took_ms: 0.0,
        });
    }
    let mut opts = SearchOptions::new(req.k)
        .exact(req.exact.unwrap_or(false))
        .include_metadata(req.include_metadata);
    if let Some(ef) = req.ef {
        opts = opts.ef(ef);
    }
    let auto_exact = req.exact.is_none() && req.ef.is_none();
    if let Some(f) = &req.filter
        && !f.is_null()
    {
        opts = opts.filter(Filter::parse(f).map_err(ApiError::from)?);
    }
    let handle = state.store.handle(info).await?;
    let store = state.store.clone();
    let include_vectors = req.include_vectors;
    let results = tokio::task::spawn_blocking(move || {
        store.search_blocking(&handle, &vector, opts, auto_exact, include_vectors)
    })
    .await??;
    state.usage.add(&info.project_id, metric::SEARCHES, 1);
    let took = started.elapsed().as_secs_f64();
    state.metrics.inc("quanta_searches_total", &[], 1.0);
    state.metrics.inc("quanta_search_seconds_sum", &[], took);
    Ok(SearchResponse {
        results,
        took_ms: (took * 1e5).round() / 100.0,
    })
}

async fn query_vector(
    state: &AppState,
    info: &CollectionInfo,
    vector: Option<Vec<f32>>,
    text: Option<String>,
) -> ApiResult<Vec<f32>> {
    match (vector, text) {
        (Some(_), Some(_)) => Err(ApiError::bad_request(
            "give either `vector` or `text`, not both",
        )),
        (Some(v), None) => {
            if v.len() != info.dimension {
                return Err(ApiError::bad_request(format!(
                    "query vector has {} dimensions, collection expects {}",
                    v.len(),
                    info.dimension
                )));
            }
            Ok(v)
        }
        (None, Some(t)) => {
            let spec = info.embedding.as_ref().ok_or_else(|| {
                ApiError::bad_request(
                    "this collection has no embedding model; search with `vector`",
                )
            })?;
            if t.trim().is_empty() {
                return Err(ApiError::bad_request("`text` is empty"));
            }
            if t.len() > state.cfg.limits.max_text_bytes {
                return Err(ApiError::limit("query text is too long"));
            }
            let provider = state.embedder.for_spec(spec)?;
            let mut v = state
                .embedder
                .embed(&provider, &[t], Purpose::Query)
                .await?;
            state.usage.add(&info.project_id, metric::EMBEDDINGS, 1);
            Ok(v.pop().unwrap_or_default())
        }
        (None, None) => Err(ApiError::bad_request("search needs `text` or `vector`")),
    }
}

/// Embed texts for a collection's model (used by SDKs that cannot embed on the device).
pub async fn embed_texts(
    state: &AppState,
    info: &CollectionInfo,
    texts: Vec<String>,
    purpose: Purpose,
) -> ApiResult<Vec<Vec<f32>>> {
    let spec = info
        .embedding
        .as_ref()
        .ok_or_else(|| ApiError::bad_request("this collection has no embedding model"))?;
    if texts.is_empty() || texts.len() > state.cfg.limits.max_batch_records {
        return Err(ApiError::bad_request(format!(
            "send between 1 and {} texts",
            state.cfg.limits.max_batch_records
        )));
    }
    if texts
        .iter()
        .any(|t| t.len() > state.cfg.limits.max_text_bytes)
    {
        return Err(ApiError::limit("a text is too long"));
    }
    let provider = state.embedder.for_spec(spec)?;
    let out = state.embedder.embed(&provider, &texts, purpose).await?;
    state
        .usage
        .add(&info.project_id, metric::EMBEDDINGS, texts.len() as i64);
    Ok(out)
}

pub async fn handle(state: &AppState, info: &CollectionInfo) -> ApiResult<Arc<Handle>> {
    state.store.handle(info).await
}
