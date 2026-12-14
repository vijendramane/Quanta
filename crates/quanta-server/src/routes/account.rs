//! Console account routes: sign-up, sign-in, email verification, password reset, profile.

use crate::auth::{
    ClientIp, SessionUser, USER_COLUMNS, User, clear_session_cookie, require_client_header,
    start_session,
};
use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::security::{
    burn_password_check, check_password_strength, hash_password, new_id, random_token, sha256_hex,
    valid_email, verify_password,
};
use crate::state::AppState;
use axum::extract::{FromRequestParts, State};
use axum::http::{HeaderMap, StatusCode, header, request::Parts};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/config", get(public_config))
        .route("/api/auth/signup", post(signup))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/logout-everywhere", post(logout_everywhere))
        .route("/api/auth/me", get(me))
        .route("/api/auth/verify-email", post(verify_email))
        .route("/api/auth/resend-verification", post(resend_verification))
        .route("/api/auth/forgot-password", post(forgot_password))
        .route("/api/auth/reset-password", post(reset_password))
        .route("/api/auth/change-password", post(change_password))
        .route("/api/auth/profile", patch(update_profile))
        .route("/api/auth/delete-account", post(delete_account))
}

/// Requires the Console header (for unauthenticated Console endpoints).
pub struct ConsoleClient;

impl FromRequestParts<AppState> for ConsoleClient {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, _: &AppState) -> ApiResult<Self> {
        require_client_header(parts)?;
        Ok(ConsoleClient)
    }
}

fn limit_auth(state: &AppState, bucket: &str) -> ApiResult<()> {
    state
        .rate
        .check(bucket, state.cfg.limits.auth_requests_per_minute)
        .map_err(ApiError::rate_limited)
}

fn user_agent(headers: &HeaderMap) -> String {
    headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

async fn public_config(State(state): State<AppState>) -> Json<Value> {
    let c = &state.cfg;
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "public_url": c.server.public_url,
        "docs_url": c.server.docs_url,
        "website_url": c.server.website_url,
        "support_email": c.server.support_email,
        "signup_enabled": c.auth.allow_signup,
        "require_email_verification": c.auth.require_email_verification,
        "password_min_length": c.auth.password_min_length,
        "oauth": { "google": c.auth.google.is_some(), "github": c.auth.github.is_some() },
        "email_delivery": c.email.mode == crate::config::EmailMode::Smtp,
        "embedding_providers": state.embedder.list(),
        "limits": {
            "max_projects_per_user": c.limits.max_projects_per_user,
            "max_collections_per_project": c.limits.max_collections_per_project,
            "max_records_per_collection": c.limits.max_records_per_collection,
            "max_storage_bytes_per_project": c.limits.max_storage_bytes_per_project,
            "max_batch_records": c.limits.max_batch_records,
            "max_import_bytes": c.server.max_import_bytes,
            "max_dimension": c.limits.max_dimension,
            "api_requests_per_minute": c.limits.api_requests_per_minute,
        },
    }))
}

async fn user_json(state: &AppState, user: &User) -> ApiResult<Value> {
    let uid = user.id.clone();
    let projects: Vec<Value> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT p.id, p.name, p.plan, p.created_at, m.role FROM projects p
                 JOIN project_members m ON m.project_id = p.id WHERE m.user_id = ?1 ORDER BY p.created_at",
            )?;
            let rows = stmt.query_map([uid], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?,
                    "plan": r.get::<_, String>(2)?, "created_at": r.get::<_, i64>(3)?,
                    "role": r.get::<_, String>(4)?,
                }))
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .await?;
    Ok(json!({ "user": user, "projects": projects }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignupRequest {
    email: String,
    password: String,
    #[serde(default)]
    name: String,
}

async fn signup(
    State(state): State<AppState>,
    _c: ConsoleClient,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Json(req): Json<SignupRequest>,
) -> ApiResult<Response> {
    limit_auth(&state, &format!("signup:{ip}"))?;
    if !state.cfg.auth.allow_signup {
        return Err(ApiError::forbidden("sign-ups are closed on this server"));
    }
    let email = req.email.trim().to_lowercase();
    if !valid_email(&email) {
        return Err(ApiError::bad_request("enter a valid email address"));
    }
    let domains = &state.cfg.auth.allowed_email_domains;
    if !domains.is_empty() {
        let domain = email.rsplit('@').next().unwrap_or_default();
        if !domains.iter().any(|d| d.eq_ignore_ascii_case(domain)) {
            return Err(ApiError::forbidden(
                "sign-ups are limited to approved email domains",
            ));
        }
    }
    check_password_strength(&req.password, state.cfg.auth.password_min_length)
        .map_err(ApiError::bad_request)?;
    let name = req.name.trim().chars().take(100).collect::<String>();
    let password = req.password.clone();
    let hash = tokio::task::spawn_blocking(move || hash_password(&password))
        .await?
        .map_err(ApiError::internal)?;
    let id = new_id("usr");
    let (id2, e2) = (id.clone(), email.clone());
    let verified = !state.cfg.auth.require_email_verification
        && state.cfg.email.mode == crate::config::EmailMode::Log;
    let inserted = state
        .db
        .call(move |c| {
            Ok(c.execute(
                "INSERT INTO users (id, email, name, password_hash, email_verified, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT (email) DO NOTHING",
                params![id2, e2, name, hash, verified as i64, now()],
            )?)
        })
        .await?;
    if inserted == 0 {
        return Err(ApiError::conflict(
            "an account with this email already exists; sign in instead",
        ));
    }
    if !verified {
        send_email_token(&state, &id, &email, "verify").await?;
    }
    state
        .audit(None, Some(&id), "account.signup", &email, &ip)
        .await;
    let cookie = start_session(&state, &id, &user_agent(&headers), &ip).await?;
    let user = load_user(&state, &id).await?;
    let body = user_json(&state, &user).await?;
    Ok((
        [(header::SET_COOKIE, cookie)],
        (StatusCode::CREATED, Json(body)),
    )
        .into_response())
}

pub async fn load_user(state: &AppState, id: &str) -> ApiResult<User> {
    let id = id.to_string();
    state
        .db
        .call(move |c| {
            c.query_row(
                &format!("SELECT {USER_COLUMNS} FROM users WHERE id = ?1"),
                [id],
                User::from_row,
            )
            .optional()?
            .ok_or_else(|| ApiError::not_found("user"))
        })
        .await
}

/// Create a one-time token (`verify`: 48 h, `reset`: 1 h) and email its link.
async fn send_email_token(
    state: &AppState,
    user_id: &str,
    email: &str,
    kind: &str,
) -> ApiResult<()> {
    let token = random_token(48);
    let hash = sha256_hex(&token);
    let ttl = if kind == "verify" { 48 * 3600 } else { 3600 };
    let (uid, k) = (user_id.to_string(), kind.to_string());
    state
        .db
        .call(move |c| {
            // Invalidate earlier unused tokens of the same kind.
            c.execute("UPDATE email_tokens SET used = 1 WHERE user_id = ?1 AND kind = ?2", params![uid, k])?;
            c.execute(
                "INSERT INTO email_tokens (token_hash, user_id, kind, expires_at) VALUES (?1, ?2, ?3, ?4)",
                params![hash, uid, k, now() + ttl],
            )?;
            Ok(())
        })
        .await?;
    let base = &state.cfg.server.public_url;
    if kind == "verify" {
        state
            .mailer
            .send_action(
                email,
                "Confirm your email for Quanta",
                "Welcome to Quanta! Confirm your email address to start creating projects.",
                "Confirm email",
                &format!("{base}/verify-email?token={token}"),
            )
            .await;
    } else {
        state
            .mailer
            .send_action(
                email,
                "Reset your Quanta password",
                "Someone (hopefully you) asked to reset the password for this Quanta account. The link is valid for one hour.",
                "Choose a new password",
                &format!("{base}/reset-password?token={token}"),
            )
            .await;
    }
    Ok(())
}

/// Consume a token; returns the user id.
async fn take_token(state: &AppState, token: &str, kind: &str) -> ApiResult<String> {
    let (hash, k) = (sha256_hex(token), kind.to_string());
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let uid: Option<String> = tx
                .query_row(
                    "SELECT user_id FROM email_tokens WHERE token_hash = ?1 AND kind = ?2 AND used = 0 AND expires_at > ?3",
                    params![hash, k, now()],
                    |r| r.get(0),
                )
                .optional()?;
            let uid = uid.ok_or_else(|| ApiError::bad_request("this link is invalid or has expired; request a new one"))?;
            tx.execute("UPDATE email_tokens SET used = 1 WHERE token_hash = ?1", [&hash])?;
            tx.commit()?;
            Ok(uid)
        })
        .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginRequest {
    email: String,
    password: String,
}

async fn login(
    State(state): State<AppState>,
    _c: ConsoleClient,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> ApiResult<Response> {
    let email = req.email.trim().to_lowercase();
    limit_auth(&state, &format!("login-ip:{ip}"))?;
    limit_auth(&state, &format!("login-email:{email}"))?;
    let e2 = email.clone();
    let row: Option<(String, Option<String>, i64)> = state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT id, password_hash, disabled FROM users WHERE email = ?1",
                [e2],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?)
        })
        .await?;
    let password = req.password.clone();
    let ok_user = tokio::task::spawn_blocking(move || match row {
        Some((id, Some(hash), 0)) if verify_password(&password, &hash) => Some(id),
        Some((_, Some(hash), _)) => {
            let _ = verify_password(&password, &hash);
            None
        }
        _ => {
            burn_password_check(&password);
            None
        }
    })
    .await?;
    let Some(id) = ok_user else {
        state
            .audit(None, None, "account.login_failed", &email, &ip)
            .await;
        return Err(ApiError::unauthorized("incorrect email or password"));
    };
    let cookie = start_session(&state, &id, &user_agent(&headers), &ip).await?;
    state.audit(None, Some(&id), "account.login", "", &ip).await;
    let user = load_user(&state, &id).await?;
    let body = user_json(&state, &user).await?;
    Ok(([(header::SET_COOKIE, cookie)], Json(body)).into_response())
}

async fn logout(State(state): State<AppState>, s: SessionUser) -> ApiResult<Response> {
    let th = s.token_hash.clone();
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM sessions WHERE token_hash = ?1", [th])?;
            Ok(())
        })
        .await?;
    Ok((
        [(header::SET_COOKIE, clear_session_cookie(&state))],
        StatusCode::NO_CONTENT,
    )
        .into_response())
}

async fn logout_everywhere(State(state): State<AppState>, s: SessionUser) -> ApiResult<Response> {
    let uid = s.user.id.clone();
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM sessions WHERE user_id = ?1", [uid])?;
            Ok(())
        })
        .await?;
    Ok((
        [(header::SET_COOKIE, clear_session_cookie(&state))],
        StatusCode::NO_CONTENT,
    )
        .into_response())
}

async fn me(State(state): State<AppState>, s: SessionUser) -> ApiResult<Json<Value>> {
    Ok(Json(user_json(&state, &s.user).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenRequest {
    token: String,
}

async fn verify_email(
    State(state): State<AppState>,
    _c: ConsoleClient,
    ClientIp(ip): ClientIp,
    Json(req): Json<TokenRequest>,
) -> ApiResult<Json<Value>> {
    limit_auth(&state, &format!("token:{ip}"))?;
    let uid = take_token(&state, &req.token, "verify").await?;
    let u2 = uid.clone();
    state
        .db
        .call(move |c| {
            c.execute("UPDATE users SET email_verified = 1 WHERE id = ?1", [u2])?;
            Ok(())
        })
        .await?;
    state
        .audit(None, Some(&uid), "account.email_verified", "", &ip)
        .await;
    Ok(Json(json!({ "verified": true })))
}

async fn resend_verification(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
) -> ApiResult<Json<Value>> {
    limit_auth(&state, &format!("resend:{}", s.user.id))?;
    limit_auth(&state, &format!("resend-ip:{ip}"))?;
    if s.user.email_verified {
        return Ok(Json(json!({ "sent": false, "already_verified": true })));
    }
    send_email_token(&state, &s.user.id, &s.user.email, "verify").await?;
    Ok(Json(json!({ "sent": true })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ForgotRequest {
    email: String,
}

async fn forgot_password(
    State(state): State<AppState>,
    _c: ConsoleClient,
    ClientIp(ip): ClientIp,
    Json(req): Json<ForgotRequest>,
) -> ApiResult<Json<Value>> {
    let email = req.email.trim().to_lowercase();
    limit_auth(&state, &format!("forgot-ip:{ip}"))?;
    limit_auth(&state, &format!("forgot-email:{email}"))?;
    let e2 = email.clone();
    let uid: Option<String> = state
        .db
        .call(move |c| {
            Ok(c.query_row(
                "SELECT id FROM users WHERE email = ?1 AND disabled = 0",
                [e2],
                |r| r.get(0),
            )
            .optional()?)
        })
        .await?;
    if let Some(uid) = uid {
        send_email_token(&state, &uid, &email, "reset").await?;
        state
            .audit(None, Some(&uid), "account.reset_requested", "", &ip)
            .await;
    }
    // Same answer whether or not the address exists.
    Ok(Json(json!({ "sent": true })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResetRequest {
    token: String,
    password: String,
}

async fn reset_password(
    State(state): State<AppState>,
    _c: ConsoleClient,
    ClientIp(ip): ClientIp,
    Json(req): Json<ResetRequest>,
) -> ApiResult<Json<Value>> {
    limit_auth(&state, &format!("token:{ip}"))?;
    check_password_strength(&req.password, state.cfg.auth.password_min_length)
        .map_err(ApiError::bad_request)?;
    let uid = take_token(&state, &req.token, "reset").await?;
    let password = req.password.clone();
    let hash = tokio::task::spawn_blocking(move || hash_password(&password))
        .await?
        .map_err(ApiError::internal)?;
    let u2 = uid.clone();
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            // Reaching the inbox proves ownership of the address.
            tx.execute(
                "UPDATE users SET password_hash = ?2, email_verified = 1 WHERE id = ?1",
                params![u2, hash],
            )?;
            tx.execute("DELETE FROM sessions WHERE user_id = ?1", [&u2])?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    state
        .audit(None, Some(&uid), "account.password_reset", "", &ip)
        .await;
    Ok(Json(json!({ "reset": true })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangePasswordRequest {
    #[serde(default)]
    current_password: Option<String>,
    new_password: String,
}

async fn change_password(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Json(req): Json<ChangePasswordRequest>,
) -> ApiResult<Json<Value>> {
    limit_auth(&state, &format!("change-pw:{}", s.user.id))?;
    check_password_strength(&req.new_password, state.cfg.auth.password_min_length)
        .map_err(ApiError::bad_request)?;
    if s.user.has_password {
        let uid = s.user.id.clone();
        let hash: String = state
            .db
            .call(move |c| {
                Ok(c.query_row(
                    "SELECT password_hash FROM users WHERE id = ?1",
                    [uid],
                    |r| r.get(0),
                )?)
            })
            .await?;
        let current = req.current_password.clone().unwrap_or_default();
        let ok = tokio::task::spawn_blocking(move || verify_password(&current, &hash)).await?;
        if !ok {
            return Err(ApiError::bad_request("current password is incorrect"));
        }
    }
    let password = req.new_password.clone();
    let hash = tokio::task::spawn_blocking(move || hash_password(&password))
        .await?
        .map_err(ApiError::internal)?;
    let (uid, keep) = (s.user.id.clone(), s.token_hash.clone());
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            tx.execute(
                "UPDATE users SET password_hash = ?2 WHERE id = ?1",
                params![uid, hash],
            )?;
            // Sign out other devices.
            tx.execute(
                "DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2",
                params![uid, keep],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await?;
    state
        .audit(None, Some(&s.user.id), "account.password_changed", "", &ip)
        .await;
    Ok(Json(json!({ "changed": true })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileRequest {
    name: String,
}

async fn update_profile(
    State(state): State<AppState>,
    s: SessionUser,
    Json(req): Json<ProfileRequest>,
) -> ApiResult<Json<Value>> {
    let name = req.name.trim().chars().take(100).collect::<String>();
    let uid = s.user.id.clone();
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE users SET name = ?2 WHERE id = ?1",
                params![uid, name],
            )?;
            Ok(())
        })
        .await?;
    let user = load_user(&state, &s.user.id).await?;
    Ok(Json(user_json(&state, &user).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteAccountRequest {
    /// The account's email address, typed to confirm.
    confirm_email: String,
}

async fn delete_account(
    State(state): State<AppState>,
    s: SessionUser,
    ClientIp(ip): ClientIp,
    Json(req): Json<DeleteAccountRequest>,
) -> ApiResult<Response> {
    if !req.confirm_email.trim().eq_ignore_ascii_case(&s.user.email) {
        return Err(ApiError::bad_request("type your email address to confirm"));
    }
    let uid = s.user.id.clone();
    let owned: Vec<String> = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT project_id FROM project_members WHERE user_id = ?1 AND role = 'owner'",
            )?;
            let rows = stmt.query_map([uid], |r| r.get(0))?;
            Ok(rows.collect::<Result<Vec<String>, _>>()?)
        })
        .await?;
    for pid in owned {
        crate::routes::projects::delete_project_data(&state, &pid).await?;
    }
    let uid = s.user.id.clone();
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM users WHERE id = ?1", [uid])?;
            Ok(())
        })
        .await?;
    state
        .audit(None, None, "account.deleted", &s.user.id, &ip)
        .await;
    Ok((
        [(header::SET_COOKIE, clear_session_cookie(&state))],
        StatusCode::NO_CONTENT,
    )
        .into_response())
}
