//! Console project routes: projects, API keys, collections, records, imports, usage, audit.

use crate::auth::{ClientIp, KeyKind, SessionUser, generate_key, require_admin, require_member};
use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::security::new_id;
use crate::service::{self, CreateCollection, RecordInput, SearchRequest, UpsertRequest};
use crate::state::AppState;
use crate::store::CollectionInfo;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Map, Value, json};

pub fn router(max_import_bytes: usize) -> Router<AppState> {
    Router::new()
        .route("/api/projects", get(list_projects).post(create_project))
        .route(
            "/api/projects/{pid}",
            get(get_project)
                .patch(rename_project)
                .delete(delete_project),
        )
        .route("/api/projects/{pid}/keys", get(list_keys).post(create_key))
        .route("/api/projects/{pid}/keys/{kid}", delete(revoke_key))
        .route(
            "/api/projects/{pid}/collections",
            get(list_collections).post(create_collection),
        )
        .route(
            "/api/projects/{pid}/collections/{name}",
            get(get_collection)
                .patch(update_collection)
                .delete(delete_collection),
        )
        .route(
            "/api/projects/{pid}/collections/{name}/records",
            get(list_records).post(upsert_records),
        )
        .route(
            "/api/projects/{pid}/collections/{name}/records/{id}",
            get(get_record).delete(delete_record),
        )
        .route(
            "/api/projects/{pid}/collections/{name}/search",
            post(search),
        )
        .route(
            "/api/projects/{pid}/collections/{name}/import",
            post(import).layer(DefaultBodyLimit::max(max_import_bytes)),
        )
        .route("/api/projects/{pid}/jobs", get(list_jobs))
        .route("/api/projects/{pid}/jobs/{jid}", get(get_job))
        .route("/api/projects/{pid}/usage", get(usage))
        .route("/api/projects/{pid}/audit", get(audit))
}

// ---------------------------------------------------------------------------- projects

async fn list_projects(State(state): State<AppState>, s: SessionUser) -> ApiResult<Json<Value>> {
    let uid = s.user.id.clone();
    let projects: Vec<Value> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT p.id, p.name, p.plan, p.created_at, m.role,
                        (SELECT COUNT(*) FROM collections WHERE project_id = p.id),
                        (SELECT COALESCE(SUM(record_count), 0) FROM collections WHERE project_id = p.id)
                 FROM projects p JOIN project_members m ON m.project_id = p.id
                 WHERE m.user_id = ?1 ORDER BY p.created_at",
            )?;
            let rows = stmt.query_map([uid], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?,
                    "plan": r.get::<_, String>(2)?, "created_at": r.get::<_, i64>(3)?,
                    "role": r.get::<_, String>(4)?, "collections": r.get::<_, i64>(5)?,
                    "records": r.get::<_, i64>(6)?,
                }))
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await?;
    Ok(Json(json!({ "projects": projects })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NameRequest {
    name: String,
}

fn clean_name(name: &str, what: &str) -> ApiResult<String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 80 {
        return Err(ApiError::bad_request(format!(
            "{what} name must be 1-80 characters"
        )));
    }
    Ok(n.to_string())
}

async fn create_project(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Json(req): Json<NameRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    if state.cfg.auth.require_email_verification && !s.user.email_verified {
        return Err(ApiError::forbidden(
            "confirm your email address before creating a project",
        ));
    }
    let name = clean_name(&req.name, "project")?;
    let id = new_id("prj");
    let (id2, uid, n2) = (id.clone(), s.user.id.clone(), name.clone());
    let max = state.cfg.limits.max_projects_per_user as i64;
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let owned: i64 = tx.query_row(
                "SELECT COUNT(*) FROM project_members WHERE user_id = ?1 AND role = 'owner'",
                [&uid],
                |r| r.get(0),
            )?;
            if owned >= max {
                return Err(ApiError::limit(format!("you can own at most {max} projects")));
            }
            let t = now();
            tx.execute(
                "INSERT INTO projects (id, name, owner_id, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![id2, n2, uid, t],
            )?;
            tx.execute(
                "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?1, ?2, 'owner', ?3)",
                params![id2, uid, t],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    state
        .audit(Some(&id), Some(&s.user.id), "project.create", &name, &ip)
        .await;
    Ok((
        StatusCode::CREATED,
        Json(
            json!({ "id": id, "name": name, "plan": "beta", "role": "owner", "created_at": now() }),
        ),
    ))
}

async fn get_project(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
) -> ApiResult<Json<Value>> {
    let role = require_member(&state, &pid, &s.user.id).await?;
    let p2 = pid.clone();
    let (name, plan, created_at): (String, String, i64) = state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT name, plan, created_at FROM projects WHERE id = ?1",
                [p2],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?)
        })
        .await?;
    let storage = state.store.project_storage_bytes(&pid).await?;
    let l = &state.cfg.limits;
    Ok(Json(json!({
        "id": pid, "name": name, "plan": plan, "created_at": created_at, "role": role,
        "storage_bytes": storage,
        "limits": {
            "max_collections": l.max_collections_per_project,
            "max_records_per_collection": l.max_records_per_collection,
            "max_storage_bytes": l.max_storage_bytes_per_project,
            "max_keys": l.max_keys_per_project,
            "api_requests_per_minute": l.api_requests_per_minute,
        },
    })))
}

async fn rename_project(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
    Json(req): Json<NameRequest>,
) -> ApiResult<Json<Value>> {
    require_admin(&state, &pid, &s.user.id).await?;
    let name = clean_name(&req.name, "project")?;
    let (p2, n2) = (pid.clone(), name.clone());
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE projects SET name = ?2 WHERE id = ?1",
                params![p2, n2],
            )?;
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "id": pid, "name": name })))
}

/// Remove a project's collections (files and registry) and the project itself.
pub async fn delete_project_data(state: &AppState, pid: &str) -> ApiResult<()> {
    for c in state.store.list(pid).await? {
        state.store.delete(&c).await?;
    }
    let p = pid.to_string();
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM projects WHERE id = ?1", [p])?;
            Ok(())
        })
        .await
}

async fn delete_project(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Path(pid): Path<String>,
) -> ApiResult<StatusCode> {
    let role = require_member(&state, &pid, &s.user.id).await?;
    if role != "owner" {
        return Err(ApiError::forbidden("only the project owner can delete it"));
    }
    delete_project_data(&state, &pid).await?;
    state
        .audit(None, Some(&s.user.id), "project.delete", &pid, &ip)
        .await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------- keys

async fn list_keys(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
) -> ApiResult<Json<Value>> {
    require_member(&state, &pid, &s.user.id).await?;
    let keys: Vec<Value> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT id, name, kind, prefix, collections, allowed_origins, created_at, last_used_at, revoked_at
                 FROM api_keys WHERE project_id = ?1 ORDER BY revoked_at IS NOT NULL, created_at DESC",
            )?;
            let rows = stmt.query_map([pid], |r| {
                let parse = |s: Option<String>| s.and_then(|s| serde_json::from_str::<Value>(&s).ok());
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?, "display": r.get::<_, String>(3)?,
                    "collections": parse(r.get(4)?), "allowed_origins": parse(r.get(5)?),
                    "created_at": r.get::<_, i64>(6)?, "last_used_at": r.get::<_, Option<i64>>(7)?,
                    "revoked_at": r.get::<_, Option<i64>>(8)?,
                }))
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await?;
    Ok(Json(json!({ "keys": keys })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateKeyRequest {
    name: String,
    kind: String,
    #[serde(default)]
    collections: Option<Vec<String>>,
    #[serde(default)]
    allowed_origins: Option<Vec<String>>,
}

async fn create_key(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Path(pid): Path<String>,
    Json(req): Json<CreateKeyRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    require_admin(&state, &pid, &s.user.id).await?;
    let name = clean_name(&req.name, "key")?;
    let kind = KeyKind::parse(&req.kind)
        .ok_or_else(|| ApiError::bad_request("kind must be \"secret\" or \"publishable\""))?;
    let collections = match req.collections {
        Some(list) if list.is_empty() => None,
        Some(list) => {
            for c in &list {
                if !crate::config::valid_name(c) {
                    return Err(ApiError::bad_request(format!(
                        "{c:?} is not a valid collection name"
                    )));
                }
            }
            Some(list)
        }
        None => None,
    };
    let origins = match req.allowed_origins {
        Some(list) if list.is_empty() => None,
        Some(list) => {
            if kind == KeyKind::Secret {
                return Err(ApiError::bad_request(
                    "allowed origins only apply to publishable keys",
                ));
            }
            for o in &list {
                let ok = o == "*"
                    || url::Url::parse(o)
                        .map(|u| u.path() == "/" && !o.ends_with('/') && u.host().is_some())
                        .unwrap_or(false);
                if !ok {
                    return Err(ApiError::bad_request(format!(
                        "{o:?} is not an origin like https://shop.example.com"
                    )));
                }
            }
            Some(list)
        }
        None => None,
    };
    let (key, display, hash) = generate_key(kind);
    let id = new_id("key");
    let (id2, p2, n2, display2) = (id.clone(), pid.clone(), name.clone(), display.clone());
    let cols = collections
        .as_ref()
        .map(|c| serde_json::to_string(c).expect("json"));
    let orgs = origins
        .as_ref()
        .map(|o| serde_json::to_string(o).expect("json"));
    let max = state.cfg.limits.max_keys_per_project as i64;
    state
        .db
        .call(move |c| {
            let n: i64 = c.query_row(
                "SELECT COUNT(*) FROM api_keys WHERE project_id = ?1 AND revoked_at IS NULL",
                [&p2],
                |r| r.get(0),
            )?;
            if n >= max {
                return Err(ApiError::limit(format!("a project can have at most {max} active keys")));
            }
            c.execute(
                "INSERT INTO api_keys (id, project_id, name, kind, prefix, key_hash, collections, allowed_origins, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![id2, p2, n2, kind.as_str(), display2, hash, cols, orgs, now()],
            )?;
            Ok(())
        })
        .await?;
    state
        .audit(
            Some(&pid),
            Some(&s.user.id),
            "key.create",
            &format!("{name} ({})", kind.as_str()),
            &ip,
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": id, "name": name, "kind": kind.as_str(), "key": key, "display": display,
            "collections": collections, "allowed_origins": origins, "created_at": now(),
        })),
    ))
}

async fn revoke_key(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Path((pid, kid)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    require_admin(&state, &pid, &s.user.id).await?;
    let (p2, k2) = (pid.clone(), kid.clone());
    let n = state
        .db
        .call(move |c| {
            Ok(c.execute(
                "UPDATE api_keys SET revoked_at = ?3 WHERE id = ?1 AND project_id = ?2 AND revoked_at IS NULL",
                params![k2, p2, now()],
            )?)
        })
        .await?;
    if n == 0 {
        return Err(ApiError::not_found("key"));
    }
    state
        .audit(Some(&pid), Some(&s.user.id), "key.revoke", &kid, &ip)
        .await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------- collections

async fn collection(
    state: &AppState,
    s: &SessionUser,
    pid: &str,
    name: &str,
) -> ApiResult<CollectionInfo> {
    require_member(state, pid, &s.user.id).await?;
    state.store.find(pid, name).await
}

async fn list_collections(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
) -> ApiResult<Json<Value>> {
    require_member(&state, &pid, &s.user.id).await?;
    let mut out = Vec::new();
    for info in state.store.list(&pid).await? {
        let bytes = state.store.collection_bytes(&info.id);
        let mut v = json!(info);
        v["storage_bytes"] = json!(bytes);
        out.push(v);
    }
    Ok(Json(json!({ "collections": out })))
}

async fn create_collection(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Path(pid): Path<String>,
    Json(req): Json<CreateCollection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    require_admin(&state, &pid, &s.user.id).await?;
    let info = service::create_collection(&state, &pid, req).await?;
    state
        .audit(
            Some(&pid),
            Some(&s.user.id),
            "collection.create",
            &info.name,
            &ip,
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(json!(service::view(&state, info).await?)),
    ))
}

async fn get_collection(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    let info = collection(&state, &s, &pid, &name).await?;
    Ok(Json(json!(service::view(&state, info).await?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateCollectionRequest {
    description: String,
}

async fn update_collection(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name)): Path<(String, String)>,
    Json(req): Json<UpdateCollectionRequest>,
) -> ApiResult<Json<Value>> {
    require_admin(&state, &pid, &s.user.id).await?;
    let info = state.store.find(&pid, &name).await?;
    if req.description.len() > 500 {
        return Err(ApiError::bad_request(
            "description must be at most 500 characters",
        ));
    }
    state
        .store
        .update_description(&info, req.description.trim())
        .await?;
    let info = state.store.find(&pid, &name).await?;
    Ok(Json(json!(service::view(&state, info).await?)))
}

async fn delete_collection(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Path((pid, name)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    require_admin(&state, &pid, &s.user.id).await?;
    let info = state.store.find(&pid, &name).await?;
    state.store.delete(&info).await?;
    state
        .audit(
            Some(&pid),
            Some(&s.user.id),
            "collection.delete",
            &name,
            &ip,
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------- records

#[derive(Deserialize)]
struct ListRecordsQuery {
    #[serde(default)]
    after: String,
    #[serde(default)]
    limit: Option<usize>,
}

async fn list_records(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name)): Path<(String, String)>,
    Query(q): Query<ListRecordsQuery>,
) -> ApiResult<Json<Value>> {
    let info = collection(&state, &s, &pid, &name).await?;
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let ids = state.store.list_ids(&info.id, &q.after, limit + 1).await?;
    let has_more = ids.len() > limit;
    let handle = service::handle(&state, &info).await?;
    let records: Vec<Value> = ids
        .iter()
        .take(limit)
        .filter_map(|id| state.store.get(&handle, id))
        .map(|r| json!({ "id": r.id, "metadata": r.metadata }))
        .collect();
    let next = if has_more {
        records
            .last()
            .and_then(|r| r["id"].as_str())
            .map(str::to_string)
    } else {
        None
    };
    Ok(Json(
        json!({ "records": records, "next": next, "total": handle.len() }),
    ))
}

async fn get_record(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name, id)): Path<(String, String, String)>,
) -> ApiResult<Json<Value>> {
    let info = collection(&state, &s, &pid, &name).await?;
    let handle = service::handle(&state, &info).await?;
    let r = state
        .store
        .get(&handle, &id)
        .ok_or_else(|| ApiError::not_found("record"))?;
    Ok(Json(
        json!({ "id": r.id, "metadata": r.metadata, "vector": r.vector }),
    ))
}

async fn upsert_records(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name)): Path<(String, String)>,
    Json(req): Json<UpsertRequest>,
) -> ApiResult<Json<Value>> {
    require_admin(&state, &pid, &s.user.id).await?;
    let info = state.store.find(&pid, &name).await?;
    Ok(Json(json!(service::upsert(&state, &info, req).await?)))
}

async fn delete_record(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name, id)): Path<(String, String, String)>,
) -> ApiResult<Json<Value>> {
    require_admin(&state, &pid, &s.user.id).await?;
    let info = state.store.find(&pid, &name).await?;
    let (n, seq) = service::delete_records(&state, &info, vec![id]).await?;
    if n == 0 {
        return Err(ApiError::not_found("record"));
    }
    Ok(Json(json!({ "deleted": n, "seq": seq })))
}

async fn search(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, name)): Path<(String, String)>,
    Json(req): Json<SearchRequest>,
) -> ApiResult<Json<Value>> {
    let info = collection(&state, &s, &pid, &name).await?;
    Ok(Json(json!(service::search(&state, &info, req).await?)))
}

// ---------------------------------------------------------------------------- import

#[derive(Deserialize)]
struct ImportQuery {
    /// `json` (array of objects), `jsonl` or `csv`.
    format: String,
    /// Field holding the record id (optional: ids are generated when missing).
    #[serde(default)]
    id_field: Option<String>,
    /// Field with the text to embed; several comma-separated fields are joined
    /// (e.g. `name,description`).
    #[serde(default)]
    text_field: Option<String>,
    /// Field with a precomputed vector (JSON array, or comma/space separated numbers in CSV).
    #[serde(default)]
    vector_field: Option<String>,
    /// Comma-separated fields to keep as metadata (default: every other field).
    #[serde(default)]
    metadata_fields: Option<String>,
}

async fn import(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Path((pid, name)): Path<(String, String)>,
    Query(q): Query<ImportQuery>,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    require_admin(&state, &pid, &s.user.id).await?;
    let info = state.store.find(&pid, &name).await?;
    if q.text_field.is_none() && q.vector_field.is_none() {
        return Err(ApiError::bad_request(
            "choose the text field (or a vector field) to import",
        ));
    }
    if q.text_field.is_some() && info.embedding.is_none() {
        return Err(ApiError::bad_request(
            "this collection stores your own vectors; choose a vector field instead of a text field",
        ));
    }
    let rows = parse_rows(&q.format, &body)?;
    if rows.is_empty() {
        return Err(ApiError::bad_request("the file contains no rows"));
    }
    let job_id = new_id("job");
    let (j2, p2, c2, u2, total) = (
        job_id.clone(),
        pid.clone(),
        info.id.clone(),
        s.user.id.clone(),
        rows.len() as i64,
    );
    state
        .db
        .call(move |c| {
            c.execute(
                "INSERT INTO jobs (id, project_id, collection_id, kind, status, total, created_by, created_at)
                 VALUES (?1, ?2, ?3, 'import', 'running', ?4, ?5, ?6)",
                params![j2, p2, c2, total, u2, now()],
            )?;
            Ok(())
        })
        .await?;
    state
        .audit(
            Some(&pid),
            Some(&s.user.id),
            "collection.import",
            &format!("{name}: {total} rows"),
            &ip,
        )
        .await;
    let st = state.clone();
    let jid = job_id.clone();
    tokio::spawn(async move { run_import(st, info, jid, rows, q).await });
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "job_id": job_id, "total": total })),
    ))
}

fn parse_rows(format: &str, body: &[u8]) -> ApiResult<Vec<Map<String, Value>>> {
    let text = std::str::from_utf8(body)
        .map_err(|_| ApiError::bad_request("the file is not UTF-8 text"))?;
    let text = text.trim_start_matches('\u{feff}');
    let as_object = |v: Value, line: usize| match v {
        Value::Object(m) => Ok(m),
        _ => Err(ApiError::bad_request(format!(
            "row {line} is not a JSON object"
        ))),
    };
    match format {
        "json" => {
            let v: Value = serde_json::from_str(text)
                .map_err(|e| ApiError::bad_request(format!("invalid JSON: {e}")))?;
            match v {
                Value::Array(items) => items
                    .into_iter()
                    .enumerate()
                    .map(|(i, v)| as_object(v, i + 1))
                    .collect(),
                _ => Err(ApiError::bad_request(
                    "a JSON file must contain an array of objects",
                )),
            }
        }
        "jsonl" => text
            .lines()
            .enumerate()
            .filter(|(_, l)| !l.trim().is_empty())
            .map(|(i, l)| {
                let v: Value = serde_json::from_str(l).map_err(|e| {
                    ApiError::bad_request(format!("line {}: invalid JSON: {e}", i + 1))
                })?;
                as_object(v, i + 1)
            })
            .collect(),
        "csv" => {
            let mut rdr = csv::ReaderBuilder::new()
                .flexible(false)
                .from_reader(text.as_bytes());
            let headers = rdr
                .headers()
                .map_err(|e| ApiError::bad_request(format!("invalid CSV header: {e}")))?
                .clone();
            let mut out = Vec::new();
            for (i, rec) in rdr.records().enumerate() {
                let rec =
                    rec.map_err(|e| ApiError::bad_request(format!("CSV row {}: {e}", i + 2)))?;
                let mut m = Map::new();
                for (h, v) in headers.iter().zip(rec.iter()) {
                    m.insert(h.trim().to_string(), csv_value(v));
                }
                out.push(m);
            }
            Ok(out)
        }
        other => Err(ApiError::bad_request(format!(
            "unsupported format {other:?}; use json, jsonl or csv"
        ))),
    }
}

/// CSV cells become numbers or booleans when they look like them, so filters like
/// `{"price": {"$lt": 50}}` work on imported data.
fn csv_value(v: &str) -> Value {
    let t = v.trim();
    if t.is_empty() {
        return Value::Null;
    }
    if let Ok(i) = t.parse::<i64>()
        && !(t.starts_with('0') && t.len() > 1)
    {
        return json!(i);
    }
    if let Ok(f) = t.parse::<f64>() {
        // Leading zeros mark codes (zip codes, SKUs), not numbers: keep those as text.
        let leading_zero = t.starts_with('0') && !t.starts_with("0.");
        if f.is_finite() && !leading_zero {
            return json!(f);
        }
    }
    match t {
        "true" | "TRUE" | "True" => Value::Bool(true),
        "false" | "FALSE" | "False" => Value::Bool(false),
        _ => Value::String(v.to_string()),
    }
}

fn parse_vector(v: &Value) -> Option<Vec<f32>> {
    match v {
        Value::Array(a) => a.iter().map(|x| x.as_f64().map(|f| f as f32)).collect(),
        Value::String(s) => s
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|p| !p.is_empty())
            .map(|p| p.parse::<f32>().ok())
            .collect(),
        _ => None,
    }
}

async fn run_import(
    state: AppState,
    info: CollectionInfo,
    job_id: String,
    rows: Vec<Map<String, Value>>,
    q: ImportQuery,
) {
    let keep: Option<Vec<String>> = q.metadata_fields.as_deref().map(|s| {
        s.split(',')
            .map(|f| f.trim().to_string())
            .filter(|f| !f.is_empty())
            .collect()
    });
    let batch_size = state.cfg.limits.max_batch_records.clamp(1, 256);
    let mut processed = 0i64;
    let mut failed = 0i64;
    let mut first_error: Option<String> = None;
    let id_prefix = job_id
        .trim_start_matches("job_")
        .chars()
        .rev()
        .take(6)
        .collect::<String>();
    let mut row_no = 0usize;
    for chunk in rows.chunks(batch_size) {
        let mut inputs = Vec::new();
        for row in chunk {
            row_no += 1;
            let id = match q.id_field.as_deref().and_then(|f| row.get(f)) {
                Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_string(),
                Some(Value::Number(n)) => n.to_string(),
                _ => format!("row-{id_prefix}-{row_no}"),
            };
            let text = q
                .text_field
                .as_deref()
                .and_then(|fields| joined_text(row, fields));
            let vector = q
                .vector_field
                .as_deref()
                .and_then(|f| row.get(f))
                .and_then(parse_vector);
            let mut meta = Map::new();
            for (k, v) in row {
                let is_special = Some(k.as_str()) == q.id_field.as_deref()
                    || Some(k.as_str()) == q.vector_field.as_deref();
                let wanted = keep.as_ref().is_none_or(|list| list.iter().any(|f| f == k));
                if !is_special && wanted && !v.is_null() {
                    meta.insert(k.clone(), v.clone());
                }
            }
            match (text, vector) {
                (_, Some(v)) => inputs.push(RecordInput {
                    id,
                    vector: Some(v),
                    text: None,
                    metadata: Some(Value::Object(meta)),
                }),
                (Some(t), None) if !t.trim().is_empty() => inputs.push(RecordInput {
                    id,
                    vector: None,
                    text: Some(t),
                    metadata: Some(Value::Object(meta)),
                }),
                _ => {
                    failed += 1;
                    first_error.get_or_insert_with(|| format!("row {row_no}: no text or vector"));
                }
            }
        }
        let n = inputs.len() as i64;
        if n > 0 {
            let req = UpsertRequest {
                records: inputs,
                store_text: Some(false),
            };
            match service::upsert(&state, &info, req).await {
                Ok(_) => processed += n,
                Err(e) => {
                    failed += n;
                    first_error.get_or_insert(e.message);
                }
            }
        }
        let (j, p, f, err) = (job_id.clone(), processed, failed, first_error.clone());
        let _ = state
            .db
            .call(move |c| {
                c.execute(
                    "UPDATE jobs SET processed = ?2, failed = ?3, error = ?4 WHERE id = ?1",
                    params![j, p, f, err],
                )?;
                Ok(())
            })
            .await;
    }
    let status = if processed == 0 {
        "failed"
    } else if failed > 0 {
        "completed_with_errors"
    } else {
        "completed"
    };
    let (j, s) = (job_id.clone(), status.to_string());
    let _ = state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE jobs SET status = ?2, finished_at = ?3 WHERE id = ?1",
                params![j, s, now()],
            )?;
            Ok(())
        })
        .await;
    tracing::info!(job = %job_id, processed, failed, status, "import finished");
}

/// The text of one or more comma-separated fields, joined with ". " (empty values skipped).
fn joined_text(row: &Map<String, Value>, fields: &str) -> Option<String> {
    let parts: Vec<String> = fields
        .split(',')
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .filter_map(|f| match row.get(f)? {
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
            Value::String(_) | Value::Null => None,
            other => Some(other.to_string()),
        })
        .collect();
    (!parts.is_empty()).then(|| parts.join(". "))
}

fn job_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>("id")?, "collection_id": r.get::<_, String>("collection_id")?,
        "collection": r.get::<_, Option<String>>("collection_name")?,
        "kind": r.get::<_, String>("kind")?, "status": r.get::<_, String>("status")?,
        "total": r.get::<_, i64>("total")?, "processed": r.get::<_, i64>("processed")?,
        "failed": r.get::<_, i64>("failed")?, "error": r.get::<_, Option<String>>("error")?,
        "created_at": r.get::<_, i64>("created_at")?, "finished_at": r.get::<_, Option<i64>>("finished_at")?,
    }))
}

const JOB_SELECT: &str = "SELECT j.*, c.name AS collection_name FROM jobs j LEFT JOIN collections c ON c.id = j.collection_id";

async fn list_jobs(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
) -> ApiResult<Json<Value>> {
    require_member(&state, &pid, &s.user.id).await?;
    let jobs: Vec<Value> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(&format!(
                "{JOB_SELECT} WHERE j.project_id = ?1 ORDER BY j.created_at DESC LIMIT 50"
            ))?;
            let rows = stmt.query_map([pid], job_json)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await?;
    Ok(Json(json!({ "jobs": jobs })))
}

async fn get_job(
    State(state): State<AppState>,
    s: SessionUser,
    Path((pid, jid)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    require_member(&state, &pid, &s.user.id).await?;
    state
        .db
        .call(move |c| {
            c.query_row(
                &format!("{JOB_SELECT} WHERE j.id = ?1 AND j.project_id = ?2"),
                params![jid, pid],
                job_json,
            )
            .optional()?
            .ok_or_else(|| ApiError::not_found("job"))
        })
        .await
        .map(Json)
}

// ---------------------------------------------------------------------------- usage & audit

#[derive(Deserialize)]
struct UsageQuery {
    #[serde(default)]
    days: Option<u32>,
}

async fn usage(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
    Query(q): Query<UsageQuery>,
) -> ApiResult<Json<Value>> {
    require_member(&state, &pid, &s.user.id).await?;
    state.usage.flush(&state.db);
    let days = q.days.unwrap_or(30).clamp(1, 365) as i64;
    let start = time::OffsetDateTime::now_utc().date() - time::Duration::days(days - 1);
    let start_s = format!(
        "{:04}-{:02}-{:02}",
        start.year(),
        u8::from(start.month()),
        start.day()
    );
    let p2 = pid.clone();
    let rows: Vec<(String, String, i64)> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT day, metric, value FROM usage_daily WHERE project_id = ?1 AND day >= ?2 ORDER BY day",
            )?;
            let rows = stmt.query_map(params![p2, start_s], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await?;
    let mut series: Map<String, Value> = Map::new();
    let mut totals: Map<String, Value> = Map::new();
    let mut day_list = Vec::new();
    for i in 0..days {
        let d = start + time::Duration::days(i);
        day_list.push(format!(
            "{:04}-{:02}-{:02}",
            d.year(),
            u8::from(d.month()),
            d.day()
        ));
    }
    for (day, m, v) in rows {
        let idx = day_list.iter().position(|d| *d == day);
        let entry = series
            .entry(m.clone())
            .or_insert_with(|| json!(vec![0i64; day_list.len()]));
        if let (Some(i), Some(arr)) = (idx, entry.as_array_mut()) {
            arr[i] = json!(v);
        }
        let t = totals.entry(m).or_insert(json!(0));
        *t = json!(t.as_i64().unwrap_or(0) + v);
    }
    let cols = state.store.list(&pid).await?;
    Ok(Json(json!({
        "days": day_list, "series": series, "totals": totals,
        "storage_bytes": state.store.project_storage_bytes(&pid).await?,
        "collections": cols.len(),
        "records": cols.iter().map(|c| c.record_count).sum::<u64>(),
    })))
}

#[derive(Deserialize)]
struct AuditQuery {
    #[serde(default)]
    limit: Option<i64>,
}

async fn audit(
    State(state): State<AppState>,
    s: SessionUser,
    Path(pid): Path<String>,
    Query(q): Query<AuditQuery>,
) -> ApiResult<Json<Value>> {
    require_member(&state, &pid, &s.user.id).await?;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let events: Vec<Value> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT a.action, a.detail, a.ip, a.at, u.email FROM audit_events a
                 LEFT JOIN users u ON u.id = a.user_id WHERE a.project_id = ?1 ORDER BY a.id DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![pid, limit], |r| {
                Ok(json!({
                    "action": r.get::<_, String>(0)?, "detail": r.get::<_, String>(1)?,
                    "ip": r.get::<_, String>(2)?, "at": r.get::<_, i64>(3)?,
                    "user": r.get::<_, Option<String>>(4)?,
                }))
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await?;
    Ok(Json(json!({ "events": events })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_cells_get_types() {
        assert_eq!(csv_value("42"), json!(42));
        let row: Map<String, Value> =
            serde_json::from_value(json!({"name": "Boots", "desc": " Warm ", "n": 3, "e": ""}))
                .unwrap();
        assert_eq!(
            joined_text(&row, "name, desc,e,n,missing").as_deref(),
            Some("Boots. Warm. 3")
        );
        assert_eq!(joined_text(&row, "e,missing"), None);
        assert_eq!(csv_value("4.5"), json!(4.5));
        assert_eq!(csv_value("0.5"), json!(0.5));
        assert_eq!(csv_value("007"), json!("007"));
        assert_eq!(csv_value("true"), json!(true));
        assert_eq!(csv_value(""), Value::Null);
        assert_eq!(csv_value("red shoes"), json!("red shoes"));
    }

    #[test]
    fn vectors_from_cells() {
        assert_eq!(parse_vector(&json!([1, 2.5])), Some(vec![1.0, 2.5]));
        assert_eq!(parse_vector(&json!("[1, 2 3]")), Some(vec![1.0, 2.0, 3.0]));
        assert_eq!(parse_vector(&json!("a,b")), None);
    }

    #[test]
    fn parses_formats() {
        assert_eq!(
            parse_rows("json", br#"[{"a":1},{"a":2}]"#).unwrap().len(),
            2
        );
        assert_eq!(
            parse_rows("jsonl", b"{\"a\":1}\n\n{\"a\":2}\n")
                .unwrap()
                .len(),
            2
        );
        let rows = parse_rows("csv", b"id,text,price\n1,red shoes,49.5\n2,blue hat,10\n").unwrap();
        assert_eq!(rows[0]["price"], json!(49.5));
        assert!(parse_rows("json", b"{\"a\":1}").is_err());
        assert!(parse_rows("xml", b"").is_err());
    }
}
