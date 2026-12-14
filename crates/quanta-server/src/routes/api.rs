//! Public REST API (`/v1`), authenticated with API keys.

use crate::auth::ApiKey;
use crate::embed::Purpose;
use crate::error::{ApiError, ApiResult};
use crate::service::{self, CreateCollection, SearchRequest, UpsertRequest};
use crate::state::AppState;
use crate::store::{CollectionInfo, encode_vector};
use crate::telemetry::metric;
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/v1/me", get(me))
        .route(
            "/v1/collections",
            get(list_collections).post(create_collection),
        )
        .route(
            "/v1/collections/{name}",
            get(get_collection).delete(delete_collection),
        )
        .route("/v1/collections/{name}/records", post(upsert_records))
        .route(
            "/v1/collections/{name}/records/delete",
            post(delete_records),
        )
        .route(
            "/v1/collections/{name}/records/{id}",
            get(get_record).delete(delete_record),
        )
        .route("/v1/collections/{name}/search", post(search))
        .route("/v1/collections/{name}/embed", post(embed))
        .route("/v1/collections/{name}/snapshot", get(snapshot))
        .route("/v1/collections/{name}/changes", get(changes))
}

async fn resolve(state: &AppState, key: &ApiKey, name: &str) -> ApiResult<CollectionInfo> {
    key.check_collection(name)?;
    state.store.find(&key.project_id, name).await
}

async fn me(State(state): State<AppState>, key: ApiKey) -> ApiResult<Json<Value>> {
    let pid = key.project_id.clone();
    let name: String = state
        .db
        .call(move |c| {
            Ok(
                c.query_row("SELECT name FROM projects WHERE id = ?1", [pid], |r| {
                    r.get(0)
                })?,
            )
        })
        .await?;
    Ok(Json(json!({
        "project": { "id": key.project_id, "name": name },
        "key": { "id": key.id, "kind": key.kind.as_str(), "collections": key.collections },
    })))
}

async fn list_collections(State(state): State<AppState>, key: ApiKey) -> ApiResult<Json<Value>> {
    let all = state.store.list(&key.project_id).await?;
    let visible: Vec<_> = all
        .into_iter()
        .filter(|c| key.check_collection(&c.name).is_ok())
        .collect();
    Ok(Json(json!({ "collections": visible })))
}

async fn create_collection(
    State(state): State<AppState>,
    key: ApiKey,
    crate::auth::ClientIp(ip): crate::auth::ClientIp,
    Json(req): Json<CreateCollection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    key.require_secret()?;
    if key.collections.is_some() {
        return Err(ApiError::forbidden(
            "keys limited to specific collections cannot create collections",
        ));
    }
    let info = service::create_collection(&state, &key.project_id, req).await?;
    state
        .audit(
            Some(&key.project_id),
            None,
            "collection.create",
            &format!("{} (api key {})", info.name, key.id),
            &ip,
        )
        .await;
    Ok((StatusCode::CREATED, Json(json!(info))))
}

async fn get_collection(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let info = resolve(&state, &key, &name).await?;
    Ok(Json(json!(service::view(&state, info).await?)))
}

async fn delete_collection(
    State(state): State<AppState>,
    key: ApiKey,
    crate::auth::ClientIp(ip): crate::auth::ClientIp,
    Path(name): Path<String>,
) -> ApiResult<StatusCode> {
    key.require_secret()?;
    let info = resolve(&state, &key, &name).await?;
    state.store.delete(&info).await?;
    state
        .audit(
            Some(&key.project_id),
            None,
            "collection.delete",
            &format!("{name} (api key {})", key.id),
            &ip,
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

async fn upsert_records(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
    Json(req): Json<UpsertRequest>,
) -> ApiResult<Json<Value>> {
    key.require_secret()?;
    let info = resolve(&state, &key, &name).await?;
    Ok(Json(json!(service::upsert(&state, &info, req).await?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteRequest {
    ids: Vec<String>,
}

async fn delete_records(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
    Json(req): Json<DeleteRequest>,
) -> ApiResult<Json<Value>> {
    key.require_secret()?;
    let info = resolve(&state, &key, &name).await?;
    let (deleted, seq) = service::delete_records(&state, &info, req.ids).await?;
    Ok(Json(json!({ "deleted": deleted, "seq": seq })))
}

async fn delete_record(
    State(state): State<AppState>,
    key: ApiKey,
    Path((name, id)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    key.require_secret()?;
    let info = resolve(&state, &key, &name).await?;
    let (deleted, seq) = service::delete_records(&state, &info, vec![id]).await?;
    if deleted == 0 {
        return Err(ApiError::not_found("record"));
    }
    Ok(Json(json!({ "deleted": deleted, "seq": seq })))
}

#[derive(Deserialize)]
struct GetRecordQuery {
    #[serde(default)]
    include_vector: bool,
}

async fn get_record(
    State(state): State<AppState>,
    key: ApiKey,
    Path((name, id)): Path<(String, String)>,
    Query(q): Query<GetRecordQuery>,
) -> ApiResult<Json<Value>> {
    let info = resolve(&state, &key, &name).await?;
    let handle = service::handle(&state, &info).await?;
    let rec = state
        .store
        .get(&handle, &id)
        .ok_or_else(|| ApiError::not_found("record"))?;
    let mut out = json!({ "id": rec.id, "metadata": rec.metadata });
    if q.include_vector {
        out["vector"] = json!(rec.vector);
    }
    Ok(Json(out))
}

async fn search(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
    Json(req): Json<SearchRequest>,
) -> ApiResult<Json<Value>> {
    let info = resolve(&state, &key, &name).await?;
    Ok(Json(json!(service::search(&state, &info, req).await?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmbedRequest {
    texts: Vec<String>,
    /// `query` (default) or `document`.
    #[serde(default)]
    purpose: Option<String>,
    /// `float` (default, JSON arrays) or `base64` (little-endian f32).
    #[serde(default)]
    encoding: Option<String>,
}

async fn embed(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
    Json(req): Json<EmbedRequest>,
) -> ApiResult<Json<Value>> {
    let info = resolve(&state, &key, &name).await?;
    let purpose = match req.purpose.as_deref() {
        None | Some("query") => Purpose::Query,
        Some("document") => {
            key.require_secret()?;
            Purpose::Document
        }
        Some(other) => return Err(ApiError::bad_request(format!("unknown purpose {other:?}"))),
    };
    let vectors = service::embed_texts(&state, &info, req.texts, purpose).await?;
    let data: Value = match req.encoding.as_deref() {
        None | Some("float") => json!(vectors),
        Some("base64") => json!(vectors.iter().map(|v| encode_vector(v)).collect::<Vec<_>>()),
        Some(other) => return Err(ApiError::bad_request(format!("unknown encoding {other:?}"))),
    };
    Ok(Json(
        json!({ "embeddings": data, "embedding": info.embedding }),
    ))
}

/// Full `.qdb` image of the collection. Supports `If-None-Match` so devices only download
/// when something changed. Response headers carry the sequence number to sync from next.
async fn snapshot(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let info = resolve(&state, &key, &name).await?;
    let handle = service::handle(&state, &info).await?;
    let etag = handle.etag();
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim() == etag))
    {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        resp.headers_mut().insert(header::ETAG, hv(&etag));
        return Ok(resp);
    }
    let store = state.store.clone();
    let h2 = handle.clone();
    let (bytes, seq) = tokio::task::spawn_blocking(move || store.snapshot_blocking(&h2)).await??;
    state
        .usage
        .add(&info.project_id, metric::SNAPSHOT_DOWNLOADS, 1);
    state
        .usage
        .add(&info.project_id, metric::BYTES_SERVED, bytes.len() as i64);
    let mut resp = Response::new(Body::from(bytes));
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.quanta.qdb"),
    );
    h.insert(header::ETAG, hv(&handle.etag()));
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    h.insert("x-quanta-seq", hv(&seq.to_string()));
    if let Some(spec) = &info.embedding {
        h.insert("x-quanta-embedding", hv(&embedding_header(&state, spec)));
    }
    Ok(resp)
}

#[derive(Deserialize)]
struct ChangesQuery {
    since: u64,
    #[serde(default)]
    limit: Option<usize>,
}

async fn changes(
    State(state): State<AppState>,
    key: ApiKey,
    Path(name): Path<String>,
    Query(q): Query<ChangesQuery>,
) -> ApiResult<Json<Value>> {
    let info = resolve(&state, &key, &name).await?;
    let handle = service::handle(&state, &info).await?;
    let max = state.cfg.sync.max_changes_per_page;
    let limit = q.limit.unwrap_or(max).clamp(1, max);
    let store = state.store.clone();
    let floor = info.floor_seq;
    let page =
        tokio::task::spawn_blocking(move || store.changes_blocking(&handle, floor, q.since, limit))
            .await??;
    state.usage.add(&info.project_id, metric::SYNC_REQUESTS, 1);
    Ok(Json(json!(page)))
}

/// The collection's embedding spec plus what a device needs to embed queries itself:
/// `on_device` is true for the built-in hash embedder, with its optional `query_prefix`.
fn embedding_header(state: &AppState, spec: &crate::embed::EmbeddingSpec) -> String {
    let mut v = json!(spec);
    if let Ok(p) = state.embedder.for_spec(spec) {
        let on_device = p.config.kind == crate::config::ProviderKind::Hash;
        v["on_device"] = json!(on_device);
        if on_device && let Some(prefix) = &p.config.query_prefix {
            v["query_prefix"] = json!(prefix);
        }
    }
    ascii_json(&v.to_string())
}

/// Escape non-ASCII characters as `\uXXXX` so JSON survives an HTTP header.
fn ascii_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_ascii() {
            out.push(c);
        } else {
            let mut buf = [0u16; 2];
            for unit in c.encode_utf16(&mut buf) {
                out.push_str(&format!("\\u{unit:04x}"));
            }
        }
    }
    out
}

fn hv(s: &str) -> HeaderValue {
    HeaderValue::from_str(s).unwrap_or_else(|_| HeaderValue::from_static(""))
}

#[cfg(test)]
mod tests {
    #[test]
    fn ascii_json_escapes_non_ascii() {
        let s = super::ascii_json(r#"{"p":"é😀"}"#);
        assert!(s.is_ascii());
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["p"], "é😀");
    }
}
