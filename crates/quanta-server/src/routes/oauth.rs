//! "Sign in with Google / GitHub" (OAuth 2.0 authorization code flow with PKCE).

use crate::auth::{ClientIp, start_session};
use crate::config::OAuthProviderConfig;
use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::security::{new_id, pkce_challenge, random_token, sha256_hex};
use crate::state::AppState;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::Value;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/auth/oauth/{provider}/start", get(start))
        .route("/api/auth/oauth/{provider}/callback", get(callback))
}

struct Endpoints {
    authorize: String,
    token: String,
    userinfo: String,
    emails: Option<String>,
    scope: &'static str,
}

fn provider<'a>(
    state: &'a AppState,
    name: &str,
) -> ApiResult<(&'a OAuthProviderConfig, Endpoints)> {
    let (cfg, defaults) = match name {
        "google" => (
            state.cfg.auth.google.as_ref(),
            Endpoints {
                authorize: "https://accounts.google.com/o/oauth2/v2/auth".into(),
                token: "https://oauth2.googleapis.com/token".into(),
                userinfo: "https://openidconnect.googleapis.com/v1/userinfo".into(),
                emails: None,
                scope: "openid email profile",
            },
        ),
        "github" => (
            state.cfg.auth.github.as_ref(),
            Endpoints {
                authorize: "https://github.com/login/oauth/authorize".into(),
                token: "https://github.com/login/oauth/access_token".into(),
                userinfo: "https://api.github.com/user".into(),
                emails: Some("https://api.github.com/user/emails".into()),
                scope: "read:user user:email",
            },
        ),
        _ => return Err(ApiError::not_found("sign-in provider")),
    };
    let cfg = cfg.ok_or_else(|| ApiError::not_found("sign-in provider"))?;
    let ep = Endpoints {
        authorize: cfg.authorize_url.clone().unwrap_or(defaults.authorize),
        token: cfg.token_url.clone().unwrap_or(defaults.token),
        userinfo: cfg.userinfo_url.clone().unwrap_or(defaults.userinfo),
        emails: cfg.emails_url.clone().or(defaults.emails),
        scope: defaults.scope,
    };
    Ok((cfg, ep))
}

fn redirect_uri(state: &AppState, name: &str) -> String {
    format!(
        "{}/api/auth/oauth/{name}/callback",
        state.cfg.server.public_url
    )
}

fn redirect(to: &str) -> Response {
    (StatusCode::SEE_OTHER, [(header::LOCATION, to.to_string())]).into_response()
}

fn login_error(message: &str) -> Response {
    let encoded: String = url::form_urlencoded::byte_serialize(message.as_bytes()).collect();
    redirect(&format!("/login?error={encoded}"))
}

async fn start(
    State(state): State<AppState>,
    Path(name): Path<String>,
    ClientIp(ip): ClientIp,
) -> ApiResult<Response> {
    state
        .rate
        .check(
            &format!("oauth:{ip}"),
            state.cfg.limits.auth_requests_per_minute,
        )
        .map_err(ApiError::rate_limited)?;
    let (cfg, ep) = provider(&state, &name)?;
    let st = random_token(32);
    let verifier = random_token(64);
    let challenge = pkce_challenge(&verifier);
    let (h, n, v) = (sha256_hex(&st), name.clone(), verifier.clone());
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM oauth_states WHERE expires_at < ?1", [now()])?;
            c.execute(
                "INSERT INTO oauth_states (state_hash, provider, verifier, expires_at) VALUES (?1, ?2, ?3, ?4)",
                params![h, n, v, now() + 600],
            )?;
            Ok(())
        })
        .await?;
    let mut url = url::Url::parse(&ep.authorize)
        .map_err(|e| ApiError::internal(format!("authorize url: {e}")))?;
    url.query_pairs_mut()
        .append_pair("client_id", &cfg.client_id)
        .append_pair("redirect_uri", &redirect_uri(&state, &name))
        .append_pair("response_type", "code")
        .append_pair("scope", ep.scope)
        .append_pair("state", &st)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    if name == "google" {
        url.query_pairs_mut()
            .append_pair("prompt", "select_account");
    }
    Ok(redirect(url.as_str()))
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

struct Identity {
    subject: String,
    email: String,
    name: String,
}

async fn callback(
    State(state): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<CallbackQuery>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
) -> Response {
    match finish(&state, &name, q, &ip, &headers).await {
        Ok(resp) => resp,
        Err(e) => {
            tracing::info!(provider = %name, "OAuth sign-in failed: {}", e.message);
            login_error(&e.message)
        }
    }
}

async fn finish(
    state: &AppState,
    name: &str,
    q: CallbackQuery,
    ip: &str,
    headers: &HeaderMap,
) -> ApiResult<Response> {
    if let Some(err) = q.error {
        return Err(ApiError::bad_request(if err == "access_denied" {
            "sign-in was cancelled".to_string()
        } else {
            format!("the provider reported an error: {err}")
        }));
    }
    let (code, st) = match (q.code, q.state) {
        (Some(c), Some(s)) => (c, s),
        _ => return Err(ApiError::bad_request("the sign-in response was incomplete")),
    };
    let (cfg, ep) = provider(state, name)?;
    let (h, n) = (sha256_hex(&st), name.to_string());
    let verifier: String = state
        .db
        .call(move |c| {
            let v: Option<String> = c
                .query_row(
                    "SELECT verifier FROM oauth_states WHERE state_hash = ?1 AND provider = ?2 AND expires_at > ?3",
                    params![h, n, now()],
                    |r| r.get(0),
                )
                .optional()?;
            c.execute("DELETE FROM oauth_states WHERE state_hash = ?1", [&h])?;
            v.ok_or_else(|| ApiError::bad_request("the sign-in attempt expired; please try again"))
        })
        .await?;

    let token_resp = state
        .http
        .post(&ep.token)
        .header(header::ACCEPT, "application/json")
        .form(&[
            ("client_id", cfg.client_id.as_str()),
            ("client_secret", cfg.client_secret.as_str()),
            ("code", code.as_str()),
            ("redirect_uri", redirect_uri(state, name).as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier.as_str()),
        ])
        .send()
        .await
        .map_err(|e| ApiError::upstream(format!("could not reach {name}: {e}")))?;
    let token: Value = token_resp
        .json()
        .await
        .map_err(|_| ApiError::upstream(format!("{name} returned an unexpected token response")))?;
    let access = token["access_token"]
        .as_str()
        .ok_or_else(|| ApiError::bad_request(format!("{name} did not grant access")))?
        .to_string();

    let identity = fetch_identity(state, name, &ep, &access).await?;
    let user_id = link_or_create(state, name, &identity).await?;
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let cookie = start_session(state, &user_id, ua, ip).await?;
    state
        .audit(
            None,
            Some(&user_id),
            "account.login",
            &format!("via {name}"),
            ip,
        )
        .await;
    let mut resp = redirect("/");
    resp.headers_mut().insert(
        header::SET_COOKIE,
        cookie
            .parse()
            .map_err(|_| ApiError::internal("cookie header"))?,
    );
    Ok(resp)
}

async fn get_json(state: &AppState, url: &str, token: &str) -> ApiResult<Value> {
    state
        .http
        .get(url)
        .bearer_auth(token)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| ApiError::upstream(format!("profile request failed: {e}")))?
        .error_for_status()
        .map_err(|e| ApiError::upstream(format!("profile request failed: {e}")))?
        .json()
        .await
        .map_err(|_| ApiError::upstream("unexpected profile response"))
}

async fn fetch_identity(
    state: &AppState,
    name: &str,
    ep: &Endpoints,
    token: &str,
) -> ApiResult<Identity> {
    let info = get_json(state, &ep.userinfo, token).await?;
    if name == "google" {
        let verified = info["email_verified"].as_bool().unwrap_or(false);
        let email = info["email"].as_str().unwrap_or_default();
        if !verified || email.is_empty() {
            return Err(ApiError::bad_request(
                "your Google account has no verified email address",
            ));
        }
        return Ok(Identity {
            subject: info["sub"].as_str().unwrap_or_default().to_string(),
            email: email.to_lowercase(),
            name: info["name"].as_str().unwrap_or_default().to_string(),
        });
    }
    // GitHub: the primary verified address comes from /user/emails.
    let emails = match &ep.emails {
        Some(url) => get_json(state, url, token).await?,
        None => Value::Null,
    };
    let email = emails
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|e| {
                    e["primary"].as_bool() == Some(true) && e["verified"].as_bool() == Some(true)
                })
                .or_else(|| list.iter().find(|e| e["verified"].as_bool() == Some(true)))
        })
        .and_then(|e| e["email"].as_str())
        .ok_or_else(|| {
            ApiError::bad_request("your GitHub account has no verified email address")
        })?;
    let subject = match &info["id"] {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => String::new(),
    };
    Ok(Identity {
        subject,
        email: email.to_lowercase(),
        name: info["name"]
            .as_str()
            .or_else(|| info["login"].as_str())
            .unwrap_or_default()
            .to_string(),
    })
}

async fn link_or_create(state: &AppState, provider: &str, id: &Identity) -> ApiResult<String> {
    if id.subject.is_empty() {
        return Err(ApiError::upstream(
            "the provider did not return an account id",
        ));
    }
    let allow_signup = state.cfg.auth.allow_signup;
    let domains = state.cfg.auth.allowed_email_domains.clone();
    let (p, sub, email, name) = (
        provider.to_string(),
        id.subject.clone(),
        id.email.clone(),
        id.name.clone(),
    );
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let t = now();
            if let Some(uid) = tx
                .query_row(
                    "SELECT u.id FROM oauth_identities o JOIN users u ON u.id = o.user_id
                     WHERE o.provider = ?1 AND o.subject = ?2 AND u.disabled = 0",
                    params![p, sub],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                return Ok(uid);
            }
            // The provider verified this address, so it may join an existing account.
            let existing: Option<(String, i64)> = tx
                .query_row("SELECT id, disabled FROM users WHERE email = ?1", [&email], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let uid = match existing {
                Some((_, 1)) => return Err(ApiError::forbidden("this account is disabled")),
                Some((uid, _)) => {
                    tx.execute("UPDATE users SET email_verified = 1 WHERE id = ?1", [&uid])?;
                    uid
                }
                None => {
                    if !allow_signup {
                        return Err(ApiError::forbidden("sign-ups are closed on this server"));
                    }
                    if !domains.is_empty() {
                        let d = email.rsplit('@').next().unwrap_or_default();
                        if !domains.iter().any(|x| x.eq_ignore_ascii_case(d)) {
                            return Err(ApiError::forbidden("sign-ups are limited to approved email domains"));
                        }
                    }
                    let uid = new_id("usr");
                    tx.execute(
                        "INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?1, ?2, ?3, 1, ?4)",
                        params![uid, email, name, t],
                    )?;
                    uid
                }
            };
            tx.execute(
                "INSERT INTO oauth_identities (provider, subject, user_id, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![p, sub, uid, t],
            )?;
            tx.commit()?;
            Ok(uid)
        })
        .await
}
