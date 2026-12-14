//! Authentication: Console sessions (cookies) and API keys.

use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::security::{random_token, sha256_hex};
use crate::state::AppState;
use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::{HeaderMap, Method, header, request::Parts};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use std::net::SocketAddr;

pub const SESSION_COOKIE: &str = "quanta_session";
/// Header every Console API call must carry. Browsers cannot add custom headers to
/// cross-site requests without a CORS preflight (which the Console API never approves), so
/// this blocks cross-site request forgery together with `SameSite=Lax` cookies.
pub const CLIENT_HEADER: &str = "x-quanta-client";

/// The caller's IP address (proxy headers are honoured only when configured).
#[derive(Clone, Debug)]
pub struct ClientIp(pub String);

impl FromRequestParts<AppState> for ClientIp {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        Ok(ClientIp(client_ip(parts, state)))
    }
}

pub fn client_ip(parts: &Parts, state: &AppState) -> String {
    if state.cfg.server.trust_proxy_headers {
        if let Some(v) = parts
            .headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            && let Some(first) = v.split(',').next()
        {
            let ip = first.trim();
            if !ip.is_empty() {
                return ip.to_string();
            }
        }
        if let Some(v) = parts.headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
            return v.trim().to_string();
        }
    }
    parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip().to_string())
        .unwrap_or_else(|| "unknown".into())
}

// ---------------------------------------------------------------------------- sessions

#[derive(Clone, Debug, Serialize)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    pub email_verified: bool,
    pub has_password: bool,
    pub created_at: i64,
}

impl User {
    pub fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<User> {
        Ok(User {
            id: r.get("id")?,
            email: r.get("email")?,
            name: r.get("name")?,
            email_verified: r.get::<_, i64>("email_verified")? != 0,
            has_password: r.get::<_, Option<String>>("password_hash")?.is_some(),
            created_at: r.get("created_at")?,
        })
    }
}

pub const USER_COLUMNS: &str = "id, email, name, email_verified, password_hash, created_at";

/// Signed-in Console user (from the session cookie).
pub struct SessionUser {
    pub user: User,
    pub token_hash: String,
}

fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

pub fn require_client_header(parts: &Parts) -> ApiResult<()> {
    if parts.headers.get(CLIENT_HEADER).is_none() {
        return Err(ApiError::forbidden(format!(
            "Console API requests must include the {CLIENT_HEADER} header"
        )));
    }
    Ok(())
}

impl FromRequestParts<AppState> for SessionUser {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        require_client_header(parts)?;
        let token = cookie_value(&parts.headers, SESSION_COOKIE)
            .ok_or_else(|| ApiError::unauthorized("sign in to continue"))?;
        let token_hash = sha256_hex(token);
        let th = token_hash.clone();
        let user = state
            .db
            .call(move |c| {
                let t = now();
                let row = c
                    .query_row(
                        &format!(
                            "SELECT {}, s.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id
                             WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND u.disabled = 0",
                            USER_COLUMNS
                                .split(", ")
                                .map(|c| format!("u.{c}"))
                                .collect::<Vec<_>>()
                                .join(", ")
                        ),
                        params![th, t],
                        |r| Ok((User::from_row(r)?, r.get::<_, i64>("last_seen_at")?)),
                    )
                    .optional()?;
                if let Some((_, seen)) = &row
                    && t - seen > 300 {
                        c.execute(
                            "UPDATE sessions SET last_seen_at = ?2 WHERE token_hash = ?1",
                            params![th, t],
                        )?;
                    }
                Ok(row.map(|r| r.0))
            })
            .await?
            .ok_or_else(|| ApiError::unauthorized("your session has expired; sign in again"))?;
        Ok(SessionUser { user, token_hash })
    }
}

/// Create a session and return its `Set-Cookie` header value.
pub async fn start_session(
    state: &AppState,
    user_id: &str,
    user_agent: &str,
    ip: &str,
) -> ApiResult<String> {
    let token = random_token(48);
    let hash = sha256_hex(&token);
    let ttl = state.cfg.auth.session_ttl_hours as i64 * 3600;
    let (uid, ua, ip) = (
        user_id.to_string(),
        truncate(user_agent, 300),
        ip.to_string(),
    );
    state
        .db
        .call(move |c| {
            let t = now();
            c.execute(
                "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, ip)
                 VALUES (?1, ?2, ?3, ?4, ?3, ?5, ?6)",
                params![hash, uid, t, t + ttl, ua, ip],
            )?;
            Ok(())
        })
        .await?;
    Ok(session_cookie(state, &token, ttl))
}

pub fn session_cookie(state: &AppState, token: &str, max_age: i64) -> String {
    let secure = if state.cfg.https() { "; Secure" } else { "" };
    format!("{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{secure}")
}

pub fn clear_session_cookie(state: &AppState) -> String {
    session_cookie(state, "", 0)
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

// ---------------------------------------------------------------------------- API keys

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyKind {
    /// Full access to a project; for servers only.
    Secret,
    /// Read-only (search, get, sync); safe to ship inside apps and web pages.
    Publishable,
}

impl KeyKind {
    pub fn as_str(self) -> &'static str {
        match self {
            KeyKind::Secret => "secret",
            KeyKind::Publishable => "publishable",
        }
    }
    pub fn prefix(self) -> &'static str {
        match self {
            KeyKind::Secret => "qk_secret_",
            KeyKind::Publishable => "qk_public_",
        }
    }
    pub fn parse(s: &str) -> Option<KeyKind> {
        match s {
            "secret" => Some(KeyKind::Secret),
            "publishable" => Some(KeyKind::Publishable),
            _ => None,
        }
    }
}

/// The API key a request authenticated with.
#[derive(Clone, Debug)]
pub struct ApiKey {
    pub id: String,
    pub project_id: String,
    pub kind: KeyKind,
    /// Collections this key may use (`None`: all).
    pub collections: Option<Vec<String>>,
}

impl ApiKey {
    pub fn require_secret(&self) -> ApiResult<()> {
        if self.kind != KeyKind::Secret {
            return Err(ApiError::forbidden(
                "this operation needs a secret key; publishable keys can only read and search",
            ));
        }
        Ok(())
    }
    pub fn check_collection(&self, name: &str) -> ApiResult<()> {
        match &self.collections {
            Some(list) if !list.iter().any(|c| c == name) => Err(ApiError::forbidden(format!(
                "this key is not allowed to use collection {name:?}"
            ))),
            _ => Ok(()),
        }
    }
}

/// Generate a key: returns (full key shown once, display prefix, hash stored).
pub fn generate_key(kind: KeyKind) -> (String, String, String) {
    let key = format!("{}{}", kind.prefix(), random_token(40));
    let display = format!(
        "{}…{}",
        &key[..kind.prefix().len() + 4],
        &key[key.len() - 4..]
    );
    let hash = sha256_hex(&key);
    (key, display, hash)
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    if let Some(v) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let v = v.trim();
        if let Some(rest) = v
            .strip_prefix("Bearer ")
            .or_else(|| v.strip_prefix("bearer "))
        {
            return Some(rest.trim());
        }
    }
    headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
}

impl FromRequestParts<AppState> for ApiKey {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let key = bearer(&parts.headers).ok_or_else(|| {
            ApiError::unauthorized("missing API key: send `Authorization: Bearer <key>`")
        })?;
        if !(key.starts_with(KeyKind::Secret.prefix())
            || key.starts_with(KeyKind::Publishable.prefix()))
        {
            return Err(ApiError::unauthorized("malformed API key"));
        }
        let hash = sha256_hex(key);
        let row = state
            .db
            .call(move |c| {
                Ok(c.query_row(
                    "SELECT id, project_id, kind, collections, allowed_origins, last_used_at FROM api_keys
                     WHERE key_hash = ?1 AND revoked_at IS NULL",
                    [hash],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, Option<String>>(3)?,
                            r.get::<_, Option<String>>(4)?,
                            r.get::<_, Option<i64>>(5)?,
                        ))
                    },
                )
                .optional()?)
            })
            .await?
            .ok_or_else(|| ApiError::unauthorized("invalid or revoked API key"))?;
        let (id, project_id, kind, collections, origins, last_used) = row;
        let kind = KeyKind::parse(&kind).ok_or_else(|| ApiError::internal("unknown key kind"))?;

        let origin = parts
            .headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok());
        if kind == KeyKind::Secret && origin.is_some() && parts.method != Method::OPTIONS {
            return Err(ApiError::forbidden(
                "secret keys must never be used from a browser; use a publishable key in web and mobile apps",
            ));
        }
        if let (Some(origin), Some(list)) = (origin, origins.as_deref()) {
            let allowed: Vec<String> = serde_json::from_str(list).unwrap_or_default();
            if !allowed.is_empty() && !allowed.iter().any(|a| a == origin || a == "*") {
                return Err(ApiError::forbidden(format!(
                    "origin {origin} is not allowed to use this key"
                )));
            }
        }
        state
            .rate
            .check(
                &format!("key:{id}"),
                state.cfg.limits.api_requests_per_minute,
            )
            .map_err(ApiError::rate_limited)?;
        state
            .usage
            .add(&project_id, crate::telemetry::metric::API_REQUESTS, 1);

        if last_used.is_none_or(|t| now() - t > 60) {
            let kid = id.clone();
            let db = state.db.clone();
            tokio::spawn(async move {
                let _ = db
                    .call(move |c| {
                        c.execute(
                            "UPDATE api_keys SET last_used_at = ?2 WHERE id = ?1",
                            params![kid, now()],
                        )?;
                        Ok(())
                    })
                    .await;
            });
        }
        Ok(ApiKey {
            id,
            project_id,
            kind,
            collections: collections.and_then(|c| serde_json::from_str(&c).ok()),
        })
    }
}

/// The caller's role in a project (`None`: no access).
pub async fn project_role(
    state: &AppState,
    project_id: &str,
    user_id: &str,
) -> ApiResult<Option<String>> {
    let (p, u) = (project_id.to_string(), user_id.to_string());
    state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT role FROM project_members WHERE project_id = ?1 AND user_id = ?2",
                params![p, u],
                |r| r.get(0),
            )
            .optional()?)
        })
        .await
}

/// Ensure the user can access the project (404 rather than 403 to avoid leaking ids).
pub async fn require_member(
    state: &AppState,
    project_id: &str,
    user_id: &str,
) -> ApiResult<String> {
    project_role(state, project_id, user_id)
        .await?
        .ok_or_else(|| ApiError::not_found("project"))
}

/// Ensure the user is the project's owner or an admin.
pub async fn require_admin(state: &AppState, project_id: &str, user_id: &str) -> ApiResult<()> {
    let role = require_member(state, project_id, user_id).await?;
    if role != "owner" && role != "admin" {
        return Err(ApiError::forbidden(
            "only project owners and admins can do this",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_have_kind_prefix_and_hidden_body() {
        let (key, display, hash) = generate_key(KeyKind::Publishable);
        assert!(key.starts_with("qk_public_"));
        assert_eq!(key.len(), "qk_public_".len() + 40);
        assert!(display.contains('…') && display.len() < key.len());
        assert_eq!(hash, sha256_hex(&key));
    }

    #[test]
    fn parses_cookies_and_bearer() {
        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            "a=1; quanta_session=tok; b=2".parse().unwrap(),
        );
        assert_eq!(cookie_value(&h, SESSION_COOKIE), Some("tok"));
        h.insert(header::AUTHORIZATION, "Bearer qk_secret_x".parse().unwrap());
        assert_eq!(bearer(&h), Some("qk_secret_x"));
    }
}
