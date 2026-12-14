//! HTTP routing and middleware.

pub mod account;
pub mod api;
pub mod oauth;
pub mod projects;

use crate::error::ApiError;
use crate::state::AppState;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{HeaderName, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use std::time::Duration;
use tower::ServiceBuilder;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{Any, CorsLayer};
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;

pub fn build(state: AppState) -> Router {
    let cfg = state.cfg.clone();
    let request_id = HeaderName::from_static("x-request-id");

    let v1_cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::IF_NONE_MATCH,
            HeaderName::from_static("x-api-key"),
        ])
        .expose_headers([
            header::ETAG,
            header::RETRY_AFTER,
            HeaderName::from_static("x-quanta-seq"),
            HeaderName::from_static("x-quanta-embedding"),
            HeaderName::from_static("x-request-id"),
        ])
        .max_age(Duration::from_secs(86_400));

    let v1 = api::router().layer(v1_cors);
    let console_api = Router::new()
        .merge(account::router())
        .merge(projects::router(cfg.server.max_import_bytes))
        .merge(oauth::router());

    let mut app = Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics))
        .merge(v1)
        .merge(console_api)
        .route("/api/{*rest}", axum::routing::any(api_not_found))
        .route("/v1/{*rest}", axum::routing::any(api_not_found));

    match cfg
        .server
        .console_dir
        .as_ref()
        .filter(|d| d.join("index.html").exists())
    {
        Some(dir) => {
            let index = dir.join("index.html");
            let serve = ServeDir::new(dir)
                .precompressed_gzip()
                .fallback(ServeFile::new(index));
            app = app.fallback_service(serve);
        }
        None => {
            if let Some(dir) = &cfg.server.console_dir {
                tracing::warn!(
                    "console_dir {} has no index.html; the Console is not served",
                    dir.display()
                );
            }
            app = app.fallback(no_console);
        }
    }

    app.layer(DefaultBodyLimit::max(cfg.server.max_body_bytes))
        .layer(middleware::from_fn_with_state(state.clone(), count_requests))
        .layer(middleware::from_fn_with_state(state.clone(), security_headers))
        .layer(
            ServiceBuilder::new()
                .layer(SetRequestIdLayer::new(request_id.clone(), MakeRequestUuid))
                .layer(
                    TraceLayer::new_for_http().make_span_with(|req: &Request| {
                        let id = req
                            .headers()
                            .get("x-request-id")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        tracing::info_span!("http", method = %req.method(), path = %req.uri().path(), request_id = %id)
                    }),
                )
                .layer(PropagateRequestIdLayer::new(request_id))
                .layer(CatchPanicLayer::custom(|_| {
                    ApiError::internal("request handler panicked").into_response()
                }))
                .layer(TimeoutLayer::with_status_code(
                    StatusCode::GATEWAY_TIMEOUT,
                    Duration::from_secs(cfg.server.request_timeout_secs),
                ))
                .layer(CompressionLayer::new()),
        )
        .with_state(state)
}

async fn api_not_found() -> ApiError {
    ApiError::not_found("endpoint")
}

async fn no_console() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": { "code": "not_found", "message": "not found (the Console is not installed on this server)" } })),
    )
        .into_response()
}

async fn healthz() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok", "version": env!("CARGO_PKG_VERSION") }))
}

/// Ready when the metadata database answers and the data directory is writable.
async fn readyz(State(state): State<AppState>) -> Response {
    let db_ok = state
        .db
        .call(|c| Ok(c.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))?))
        .await
        .is_ok();
    let probe = state.cfg.storage.data_dir.join(".ready-probe");
    let disk_ok = tokio::fs::write(&probe, b"ok").await.is_ok()
        && tokio::fs::remove_file(&probe).await.is_ok();
    let status = if db_ok && disk_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({ "database": db_ok, "storage": disk_ok })),
    )
        .into_response()
}

async fn metrics(State(state): State<AppState>, req: Request) -> Response {
    if !state.cfg.metrics.enabled {
        return ApiError::not_found("endpoint").into_response();
    }
    if let Some(token) = &state.cfg.metrics.token {
        let given = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or("");
        if !crate::security::constant_eq(given, token) {
            return ApiError::unauthorized("metrics token required").into_response();
        }
    }
    let text = state.metrics.render(&[
        ("quanta_open_collections", state.store.open_count() as f64),
        (
            "quanta_uptime_seconds",
            state.started.elapsed().as_secs_f64(),
        ),
    ]);
    ([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], text).into_response()
}

async fn count_requests(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let group = if path.starts_with("/v1/") {
        "api"
    } else if path.starts_with("/api/") {
        "console_api"
    } else {
        "other"
    };
    let resp = next.run(req).await;
    let class = match resp.status().as_u16() {
        200..=299 => "2xx",
        300..=399 => "3xx",
        400..=499 => "4xx",
        _ => "5xx",
    };
    state.metrics.inc(
        "quanta_http_requests_total",
        &[("group", group), ("status", class)],
        1.0,
    );
    resp
}

async fn security_headers(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let is_asset = req.uri().path().starts_with("/assets/");
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        "referrer-policy",
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=(), payment=()"),
    );
    if state.cfg.https() {
        h.insert(
            "strict-transport-security",
            HeaderValue::from_static("max-age=63072000; includeSubDomains"),
        );
    }
    let is_html = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/html"));
    if is_html {
        h.insert(
            "content-security-policy",
            HeaderValue::from_static(
                "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
                 img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; \
                 frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
            ),
        );
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    } else if is_asset && resp.status().is_success() {
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    resp
}
