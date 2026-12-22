//! End-to-end tests of the server through its real router: accounts, projects, keys,
//! collections, search, sync, imports, OAuth, embeddings over HTTP, limits and restarts.

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use http_body_util::BodyExt;
use quanta_server::config::{Config, EmbeddingProviderConfig, OAuthProviderConfig, ProviderKind};
use quanta_server::state::{App, AppState};
use serde_json::{Value, json};
use std::path::Path;
use tower::ServiceExt;

struct Server {
    app: Router,
    state: AppState,
    cookie: Option<String>,
}

struct Resp {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

fn config(dir: &Path) -> Config {
    let mut c = Config::default();
    c.storage.data_dir = dir.to_path_buf();
    c.storage.sync_writes = false;
    c.log.level = "warn".into();
    c
}

impl Server {
    fn new(cfg: Config) -> Server {
        let state = App::new(cfg).expect("app");
        let app = quanta_server::routes::build(state.clone());
        Server {
            app,
            state,
            cookie: None,
        }
    }

    async fn call(
        &self,
        method: Method,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> Resp {
        let mut b = Request::builder().method(method).uri(path);
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let body = match body {
            Some(v) => {
                b = b.header(header::CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(&v).unwrap())
            }
            None => Body::empty(),
        };
        let resp = self
            .app
            .clone()
            .oneshot(b.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let body = resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec();
        Resp {
            status,
            headers,
            body,
        }
    }

    /// Console call with the session cookie and client header.
    async fn console(&self, method: Method, path: &str, body: Option<Value>) -> Resp {
        let mut h = vec![("x-quanta-client", "console")];
        let cookie;
        if let Some(c) = &self.cookie {
            cookie = c.clone();
            h.push(("cookie", cookie.as_str()));
        }
        self.call(method, path, &h, body).await
    }

    async fn api(&self, key: &str, method: Method, path: &str, body: Option<Value>) -> Resp {
        let auth = format!("Bearer {key}");
        self.call(method, path, &[("authorization", auth.as_str())], body)
            .await
    }

    fn take_cookie(&mut self, r: &Resp) {
        let set = r
            .headers
            .get(header::SET_COOKIE)
            .expect("set-cookie")
            .to_str()
            .unwrap();
        self.cookie = Some(set.split(';').next().unwrap().to_string());
    }

    fn last_link(&self, to: &str) -> String {
        let outbox = self.state.mailer.outbox.lock();
        let mail = outbox
            .iter()
            .rev()
            .find(|m| m.to == to)
            .expect("email sent");
        mail.text
            .lines()
            .find(|l| l.starts_with("http"))
            .expect("link")
            .to_string()
    }

    /// Sign up, verify the email, create a project and both kinds of keys.
    async fn onboard(&mut self, email: &str) -> (String, String, String) {
        let r = self
            .console(
                Method::POST,
                "/api/auth/signup",
                Some(json!({"email": email, "password": "a strong passphrase", "name": "Ada"})),
            )
            .await;
        assert_eq!(r.status, StatusCode::CREATED, "{}", r.json());
        self.take_cookie(&r);
        let link = self.last_link(email);
        let token = link.split("token=").nth(1).unwrap().to_string();
        let r = self
            .console(
                Method::POST,
                "/api/auth/verify-email",
                Some(json!({"token": token})),
            )
            .await;
        assert_eq!(r.status, StatusCode::OK);
        let r = self
            .console(Method::POST, "/api/projects", Some(json!({"name": "Shop"})))
            .await;
        assert_eq!(r.status, StatusCode::CREATED, "{}", r.json());
        let pid = r.json()["id"].as_str().unwrap().to_string();
        let secret = self
            .console(
                Method::POST,
                &format!("/api/projects/{pid}/keys"),
                Some(json!({"name": "backend", "kind": "secret"})),
            )
            .await
            .json()["key"]
            .as_str()
            .unwrap()
            .to_string();
        let public = self
            .console(
                Method::POST,
                &format!("/api/projects/{pid}/keys"),
                Some(json!({"name": "app", "kind": "publishable"})),
            )
            .await
            .json()["key"]
            .as_str()
            .unwrap()
            .to_string();
        (pid, secret, public)
    }
}

const PRODUCTS: &[(&str, &str, &str, f64)] = &[
    (
        "p1",
        "Red running shoes with breathable mesh",
        "shoes",
        79.0,
    ),
    (
        "p2",
        "Waterproof hiking boots for mountain trails",
        "shoes",
        129.0,
    ),
    ("p3", "Blue cotton t-shirt, relaxed fit", "clothing", 19.0),
    ("p4", "Insulated winter jacket with hood", "clothing", 149.0),
    (
        "p5",
        "Stainless steel water bottle, keeps drinks cold",
        "accessories",
        25.0,
    ),
    (
        "p6",
        "Lightweight running shorts with pockets",
        "clothing",
        35.0,
    ),
    ("p7", "Trail running shoes with grippy soles", "shoes", 99.0),
    ("p8", "Leather wallet with card slots", "accessories", 45.0),
];

fn product_records() -> Value {
    json!({
        "records": PRODUCTS.iter().map(|(id, text, cat, price)| json!({
            "id": id, "text": text, "metadata": {"category": cat, "price": price}
        })).collect::<Vec<_>>()
    })
}

#[tokio::test]
async fn health_ready_metrics() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::new(config(dir.path()));
    assert_eq!(
        s.call(Method::GET, "/healthz", &[], None).await.status,
        StatusCode::OK
    );
    let r = s.call(Method::GET, "/readyz", &[], None).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    let r = s.call(Method::GET, "/metrics", &[], None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&r.body).contains("quanta_open_collections"));
    let r = s.call(Method::GET, "/v1/nope", &[], None).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"]["code"], "not_found");
    assert!(r.headers.contains_key("x-request-id"));
    assert_eq!(r.headers["x-content-type-options"], "nosniff");
}

#[tokio::test]
async fn account_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Server::new(config(dir.path()));

    // The Console header is mandatory (CSRF protection).
    let r = s
        .call(
            Method::POST,
            "/api/auth/signup",
            &[],
            Some(json!({"email": "a@x.io", "password": "a strong passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    // Validation.
    let r = s
        .console(
            Method::POST,
            "/api/auth/signup",
            Some(json!({"email": "bad", "password": "a strong passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s
        .console(
            Method::POST,
            "/api/auth/signup",
            Some(json!({"email": "a@x.io", "password": "short"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    let r = s
        .console(Method::POST, "/api/auth/signup", Some(json!({"email": "Ada@Example.com", "password": "a strong passphrase", "name": "Ada"})))
        .await;
    assert_eq!(r.status, StatusCode::CREATED);
    s.take_cookie(&r);
    assert_eq!(r.json()["user"]["email"], "ada@example.com");
    assert_eq!(r.json()["user"]["email_verified"], false);
    let cookie_header = r.headers[header::SET_COOKIE].to_str().unwrap();
    assert!(cookie_header.contains("HttpOnly") && cookie_header.contains("SameSite=Lax"));

    // Duplicate (case-insensitive).
    let r = s
        .console(
            Method::POST,
            "/api/auth/signup",
            Some(json!({"email": "ADA@example.com", "password": "a strong passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CONFLICT);

    // Unverified users cannot create projects.
    let r = s
        .console(Method::POST, "/api/projects", Some(json!({"name": "P"})))
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    let link = s.last_link("ada@example.com");
    assert!(link.starts_with("http://localhost:8080/verify-email?token="));
    let token = link.split("token=").nth(1).unwrap();
    let r = s
        .console(
            Method::POST,
            "/api/auth/verify-email",
            Some(json!({"token": token})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    // Tokens are single use.
    let r = s
        .console(
            Method::POST,
            "/api/auth/verify-email",
            Some(json!({"token": token})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let me = s.console(Method::GET, "/api/auth/me", None).await.json();
    assert_eq!(me["user"]["email_verified"], true);

    // Logout and log back in.
    let r = s.console(Method::POST, "/api/auth/logout", None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert_eq!(
        s.console(Method::GET, "/api/auth/me", None).await.status,
        StatusCode::UNAUTHORIZED
    );
    let r = s
        .console(
            Method::POST,
            "/api/auth/login",
            Some(json!({"email": "ada@example.com", "password": "wrong password!"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let r = s
        .console(
            Method::POST,
            "/api/auth/login",
            Some(json!({"email": "nobody@example.com", "password": "whatever123"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let r = s
        .console(
            Method::POST,
            "/api/auth/login",
            Some(json!({"email": "ADA@example.com", "password": "a strong passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    s.take_cookie(&r);

    // Password reset: same answer for unknown emails, old sessions revoked after reset.
    let r = s
        .console(
            Method::POST,
            "/api/auth/forgot-password",
            Some(json!({"email": "nobody@example.com"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let r = s
        .console(
            Method::POST,
            "/api/auth/forgot-password",
            Some(json!({"email": "ada@example.com"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let link = s.last_link("ada@example.com");
    assert!(link.contains("/reset-password?token="));
    let token = link.split("token=").nth(1).unwrap();
    let r = s
        .console(
            Method::POST,
            "/api/auth/reset-password",
            Some(json!({"token": token, "password": "another good passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(
        s.console(Method::GET, "/api/auth/me", None).await.status,
        StatusCode::UNAUTHORIZED
    );
    let r = s
        .console(
            Method::POST,
            "/api/auth/login",
            Some(json!({"email": "ada@example.com", "password": "another good passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    s.take_cookie(&r);

    // Change password needs the current one.
    let r = s.console(Method::POST, "/api/auth/change-password", Some(json!({"current_password": "nope nope nope", "new_password": "third good passphrase"}))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s.console(Method::POST, "/api/auth/change-password", Some(json!({"current_password": "another good passphrase", "new_password": "third good passphrase"}))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(
        s.console(Method::GET, "/api/auth/me", None).await.status,
        StatusCode::OK
    );

    // Delete the account (and everything it owns).
    let r = s
        .console(
            Method::POST,
            "/api/projects",
            Some(json!({"name": "Doomed"})),
        )
        .await;
    let pid = r.json()["id"].as_str().unwrap().to_string();
    s.console(
        Method::POST,
        &format!("/api/projects/{pid}/collections"),
        Some(json!({"name": "c"})),
    )
    .await;
    let r = s
        .console(
            Method::POST,
            "/api/auth/delete-account",
            Some(json!({"confirm_email": "wrong@example.com"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s
        .console(
            Method::POST,
            "/api/auth/delete-account",
            Some(json!({"confirm_email": "ada@example.com"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let files: Vec<_> = std::fs::read_dir(dir.path().join("collections"))
        .unwrap()
        .collect();
    assert!(files.is_empty(), "collection files removed");
    let r = s
        .console(
            Method::POST,
            "/api/auth/login",
            Some(json!({"email": "ada@example.com", "password": "third good passphrase"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn projects_are_private_to_members() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = Server::new(config(dir.path()));
    let (pid, _, _) = a.onboard("a@example.com").await;
    let mut b = Server {
        app: a.app.clone(),
        state: a.state.clone(),
        cookie: None,
    };
    b.onboard("b@example.com").await;
    let r = b
        .console(Method::GET, &format!("/api/projects/{pid}"), None)
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let r = b
        .console(Method::GET, &format!("/api/projects/{pid}/keys"), None)
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let r = b
        .console(Method::DELETE, &format!("/api/projects/{pid}"), None)
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn text_search_filters_and_key_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Server::new(config(dir.path()));
    let (pid, secret, public) = s.onboard("shop@example.com").await;

    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "products", "description": "catalog"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.json());
    assert_eq!(r.json()["dimension"], 512);
    assert_eq!(r.json()["embedding"]["provider"], "builtin");

    // Publishable keys cannot write.
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/records",
            Some(product_records()),
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/products/records",
            Some(product_records()),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    assert_eq!(r.json()["upserted"], 8);

    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "shoes for running", "k": 3})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    let hits = r.json()["results"].as_array().unwrap().clone();
    assert_eq!(hits.len(), 3);
    let top: Vec<&str> = hits.iter().map(|h| h["id"].as_str().unwrap()).collect();
    assert!(top.contains(&"p1") && top.contains(&"p7"), "{top:?}");
    assert!(hits[0]["score"].as_f64().unwrap() > 0.0);
    assert!(hits[0]["metadata"]["text"].as_str().is_some());

    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({
                "text": "running", "k": 10, "filter": {"category": "shoes", "price": {"$lt": 90}}
            })),
        )
        .await;
    let ids: Vec<String> = r.json()["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids, vec!["p1".to_string()]);

    // Exhaustive by default at this size; the index stays available on request.
    let mut answers = Vec::new();
    for extra in [
        json!({}),
        json!({"exact": true}),
        json!({"exact": false}),
        json!({"ef": 50}),
    ] {
        let mut body = json!({"text": "shoes for running", "k": 3});
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let r = s
            .api(
                &public,
                Method::POST,
                "/v1/collections/products/search",
                Some(body),
            )
            .await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.json());
        answers.push(r.json()["results"][0]["id"].clone());
    }
    assert!(answers.iter().all(|a| *a == answers[0]), "{answers:?}");

    // Bad filter / bad k / both text and vector.
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "x", "filter": {"a": {"$regex": "x"}}})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "x", "k": 0})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "x", "vector": [1.0]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "x", "unknown": 1})),
        )
        .await;
    assert!(r.status.is_client_error());

    // Text with no searchable words: rejected on write, no results on search.
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/products/records",
            Some(json!({"records": [{"id": "x", "text": "the of a"}]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert!(
        r.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("no searchable words")
    );
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "the"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    assert!(r.json()["results"].as_array().unwrap().is_empty());

    // Get / delete records.
    let r = s
        .api(
            &public,
            Method::GET,
            "/v1/collections/products/records/p3",
            None,
        )
        .await;
    assert_eq!(r.json()["metadata"]["category"], "clothing");
    let r = s
        .api(
            &public,
            Method::DELETE,
            "/v1/collections/products/records/p3",
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    let r = s
        .api(
            &secret,
            Method::DELETE,
            "/v1/collections/products/records/p3",
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let r = s
        .api(
            &public,
            Method::GET,
            "/v1/collections/products/records/p3",
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);

    // Invalid keys, secret key from a browser, restricted keys, allowed origins.
    let r = s
        .api("qk_secret_nope", Method::GET, "/v1/collections", None)
        .await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let auth = format!("Bearer {secret}");
    let r = s
        .call(
            Method::GET,
            "/v1/collections",
            &[("authorization", &auth), ("origin", "https://evil.example")],
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    let r = s
        .console(Method::POST, &format!("/api/projects/{pid}/keys"), Some(json!({
            "name": "web", "kind": "publishable", "collections": ["other"], "allowed_origins": ["https://shop.example.com"]
        })))
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.json());
    let limited = r.json()["key"].as_str().unwrap().to_string();
    let auth = format!("Bearer {limited}");
    let r = s
        .call(
            Method::POST,
            "/v1/collections/products/search",
            &[
                ("authorization", &auth),
                ("origin", "https://shop.example.com"),
            ],
            Some(json!({"text": "x"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN, "collection not allowed");
    let r = s
        .call(
            Method::GET,
            "/v1/collections",
            &[
                ("authorization", &auth),
                ("origin", "https://other.example.com"),
            ],
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN, "origin not allowed");
    let r = s
        .call(
            Method::GET,
            "/v1/collections",
            &[
                ("authorization", &auth),
                ("origin", "https://shop.example.com"),
            ],
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["collections"].as_array().unwrap().len(), 0);

    // Revoked keys stop working.
    let keys = s
        .console(Method::GET, &format!("/api/projects/{pid}/keys"), None)
        .await
        .json();
    assert!(
        keys.to_string().find("qk_secret_").is_none() || !keys.to_string().contains(&secret),
        "full keys never listed"
    );
    let kid = keys["keys"]
        .as_array()
        .unwrap()
        .iter()
        .find(|k| k["name"] == "app")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let r = s
        .console(
            Method::DELETE,
            &format!("/api/projects/{pid}/keys/{kid}"),
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let r = s.api(&public, Method::GET, "/v1/collections", None).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);

    // CORS preflight for the public API.
    let r = s
        .call(
            Method::OPTIONS,
            "/v1/collections/products/search",
            &[
                ("origin", "https://shop.example.com"),
                ("access-control-request-method", "POST"),
                (
                    "access-control-request-headers",
                    "authorization,content-type",
                ),
            ],
            None,
        )
        .await;
    assert!(r.status.is_success());
    assert_eq!(r.headers["access-control-allow-origin"], "*");
}

#[tokio::test]
async fn snapshot_and_incremental_sync_reproduce_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Server::new(config(dir.path()));
    let (_, secret, public) = s.onboard("sync@example.com").await;
    s.api(
        &secret,
        Method::POST,
        "/v1/collections",
        Some(json!({"name": "products"})),
    )
    .await;
    s.api(
        &secret,
        Method::POST,
        "/v1/collections/products/records",
        Some(product_records()),
    )
    .await;

    // First download: full snapshot.
    let r = s
        .api(
            &public,
            Method::GET,
            "/v1/collections/products/snapshot",
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let etag = r.headers[header::ETAG].to_str().unwrap().to_string();
    let seq: u64 = r.headers["x-quanta-seq"].to_str().unwrap().parse().unwrap();
    assert_eq!(seq, 8);
    assert!(r.headers.contains_key("x-quanta-embedding"));
    let mut local = quanta::Database::from_bytes(&r.body).unwrap();
    assert_eq!(local.len(), 8);

    // Unchanged: 304.
    let auth = format!("Bearer {public}");
    let r = s
        .call(
            Method::GET,
            "/v1/collections/products/snapshot",
            &[("authorization", &auth), ("if-none-match", &etag)],
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_MODIFIED);

    // Changes on the server: update, insert, delete.
    s.api(&secret, Method::POST, "/v1/collections/products/records", Some(json!({"records": [
        {"id": "p1", "text": "Red running shoes, now on sale", "metadata": {"category": "shoes", "price": 59}},
        {"id": "p9", "text": "Wool socks for hiking", "metadata": {"category": "accessories", "price": 12}},
    ]}))).await;
    s.api(
        &secret,
        Method::POST,
        "/v1/collections/products/records/delete",
        Some(json!({"ids": ["p2", "p8", "missing"]})),
    )
    .await;

    // Page through changes with a small page size.
    let mut since = seq;
    let mut pages = 0;
    loop {
        let r = s
            .api(
                &public,
                Method::GET,
                &format!("/v1/collections/products/changes?since={since}&limit=2"),
                None,
            )
            .await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.json());
        let page = r.json();
        assert_eq!(page["reset"], false);
        for u in page["upserts"].as_array().unwrap() {
            let v = quanta_server::store::decode_vector(u["vector"].as_str().unwrap()).unwrap();
            local
                .upsert(u["id"].as_str().unwrap(), &v, Some(u["metadata"].clone()))
                .unwrap();
        }
        for d in page["deletes"].as_array().unwrap() {
            local.delete(d.as_str().unwrap()).unwrap();
        }
        since = page["next"].as_u64().unwrap();
        pages += 1;
        if !page["has_more"].as_bool().unwrap() {
            break;
        }
    }
    assert!(pages >= 2);
    let r = s
        .api(
            &public,
            Method::GET,
            "/v1/collections/products/snapshot",
            None,
        )
        .await;
    let server = quanta::Database::from_bytes(&r.body).unwrap();
    assert_eq!(
        since,
        r.headers["x-quanta-seq"]
            .to_str()
            .unwrap()
            .parse::<u64>()
            .unwrap()
    );
    let mut a = local.ids();
    let mut b = server.ids();
    a.sort();
    b.sort();
    assert_eq!(a, b);
    for id in &a {
        let (x, y) = (local.get(id).unwrap(), server.get(id).unwrap());
        assert_eq!(x.metadata, y.metadata, "{id}");
        assert!(
            x.vector
                .iter()
                .zip(&y.vector)
                .all(|(a, b)| (a - b).abs() < 1e-6),
            "{id}"
        );
    }
    // Nothing new.
    let page = s
        .api(
            &public,
            Method::GET,
            &format!("/v1/collections/products/changes?since={since}"),
            None,
        )
        .await
        .json();
    assert!(
        page["upserts"].as_array().unwrap().is_empty()
            && page["deletes"].as_array().unwrap().is_empty()
    );
    // A cursor from the future asks the device to re-download.
    let page = s
        .api(
            &public,
            Method::GET,
            "/v1/collections/products/changes?since=999999",
            None,
        )
        .await
        .json();
    assert_eq!(page["reset"], true);

    // Local search on the synced copy matches server search.
    let q = quanta::HashEmbedder::new(512).embed("hiking socks");
    let local_top = local.search(&q, &quanta::SearchOptions::new(1)).unwrap()[0]
        .id
        .clone();
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "hiking socks", "k": 1})),
        )
        .await;
    assert_eq!(r.json()["results"][0]["id"], local_top);
    assert_eq!(local_top, "p9");
}

#[tokio::test]
async fn own_vectors_and_validation() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Server::new(config(dir.path()));
    let (_, secret, _) = s.onboard("vec@example.com").await;
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "images", "embedding": "none", "dimension": 3, "metric": "l2"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.json());
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "images"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CONFLICT);
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "Bad Name"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "x", "embedding": "none"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    let r = s.api(&secret, Method::POST, "/v1/collections/images/records", Some(json!({"records": [
        {"id": "a", "vector": [0, 0, 0]}, {"id": "b", "vector": [1, 0, 0]}, {"id": "c", "vector": [5, 5, 5]}
    ]}))).await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    // Batches are all-or-nothing.
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/images/records",
            Some(json!({"records": [
                {"id": "d", "vector": [1, 1, 1]}, {"id": "e", "vector": [1, 1]}
            ]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert!(
        r.json()["error"]["message"]
            .as_str()
            .unwrap()
            .contains("record 1")
    );
    let r = s
        .api(
            &secret,
            Method::GET,
            "/v1/collections/images/records/d",
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    for bad in [
        json!({"records": [{"id": "x", "text": "no model"}]}),
        json!({"records": [{"id": "", "vector": [1, 2, 3]}]}),
        json!({"records": [{"id": "x", "vector": [1, 2, 3], "metadata": [1]}]}),
        json!({"records": [{"id": "x"}]}),
        json!({"records": [{"id": "x", "vector": [1, 2, 3]}, {"id": "x", "vector": [1, 2, 3]}]}),
        json!({"records": []}),
    ] {
        let r = s
            .api(
                &secret,
                Method::POST,
                "/v1/collections/images/records",
                Some(bad.clone()),
            )
            .await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/images/search",
            Some(json!({"vector": [0.9, 0, 0], "k": 2, "include_vectors": true})),
        )
        .await;
    let res = r.json()["results"].clone();
    assert_eq!(res[0]["id"], "b");
    assert_eq!(res[0]["vector"], json!([1.0, 0.0, 0.0]));
    assert!((res[0]["distance"].as_f64().unwrap() - 0.1).abs() < 1e-5);
    assert!(res[0].get("score").is_none());
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/images/search",
            Some(json!({"text": "cat"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    let r = s
        .api(&secret, Method::DELETE, "/v1/collections/images", None)
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let r = s
        .api(&secret, Method::GET, "/v1/collections/images", None)
        .await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn limits_and_rate_limiting() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.limits.max_collections_per_project = 1;
    cfg.limits.max_records_per_collection = 3;
    cfg.limits.max_batch_records = 2;
    cfg.limits.api_requests_per_minute = 8;
    let mut s = Server::new(cfg);
    let (_, secret, _) = s.onboard("limits@example.com").await;
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "a"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED);
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "b"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
    let r = s.api(&secret, Method::POST, "/v1/collections/a/records", Some(json!({"records": [
        {"id": "1", "text": "apple"}, {"id": "2", "text": "banana"}, {"id": "3", "text": "cherry"}]}))).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE, "batch limit");
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/a/records",
            Some(json!({"records": [{"id": "1", "text": "apple"}, {"id": "2", "text": "banana"}]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/a/records",
            Some(json!({"records": [{"id": "3", "text": "cherry"}]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/a/records",
            Some(json!({"records": [{"id": "4", "text": "dates"}]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE, "record limit");
    // Replacing an existing record is still allowed at the limit.
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/a/records",
            Some(json!({"records": [{"id": "3", "text": "cherries"}]})),
        )
        .await;
    assert!(r.status == StatusCode::OK || r.status == StatusCode::TOO_MANY_REQUESTS);
    let mut limited = false;
    for _ in 0..10 {
        let r = s.api(&secret, Method::GET, "/v1/collections", None).await;
        if r.status == StatusCode::TOO_MANY_REQUESTS {
            assert!(r.headers.contains_key(header::RETRY_AFTER));
            limited = true;
            break;
        }
    }
    assert!(limited);
}

#[tokio::test]
async fn console_collections_records_import_usage_audit() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Server::new(config(dir.path()));
    let (pid, _, _) = s.onboard("console@example.com").await;
    let base = format!("/api/projects/{pid}");
    let r = s
        .console(
            Method::POST,
            &format!("{base}/collections"),
            Some(json!({"name": "faq", "description": "help center"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED, "{}", r.json());
    assert_eq!(r.json()["compression"]["trained"], false);

    // CSV import (runs in the background).
    let csv = "sku,title,price,in_stock\nA-1,Reset your password from the login page,0,true\nA-2,Download invoices from billing settings,0,true\nA-3,Change the delivery address before shipping,0,false\nA-4,,0,true\n";
    let req = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "{base}/collections/faq/import?format=csv&id_field=sku&text_field=title"
        ))
        .header("x-quanta-client", "console")
        .header("cookie", s.cookie.clone().unwrap())
        .body(Body::from(csv))
        .unwrap();
    let resp = s.app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let job: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let jid = job["job_id"].as_str().unwrap().to_string();
    let mut status = Value::Null;
    for _ in 0..100 {
        status = s
            .console(Method::GET, &format!("{base}/jobs/{jid}"), None)
            .await
            .json();
        if status["status"] != "running" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(status["status"], "completed_with_errors", "{status}");
    assert_eq!(status["processed"], 3);
    assert_eq!(status["failed"], 1);

    let r = s
        .console(
            Method::GET,
            &format!("{base}/collections/faq/records?limit=2"),
            None,
        )
        .await
        .json();
    assert_eq!(r["total"], 3);
    assert_eq!(r["records"].as_array().unwrap().len(), 2);
    assert_eq!(r["records"][0]["id"], "A-1");
    assert_eq!(r["records"][0]["metadata"]["in_stock"], true);
    assert_eq!(r["records"][0]["metadata"]["price"], 0);
    let next = r["next"].as_str().unwrap();
    let r = s
        .console(
            Method::GET,
            &format!("{base}/collections/faq/records?after={next}"),
            None,
        )
        .await
        .json();
    assert_eq!(r["records"].as_array().unwrap().len(), 1);
    assert!(r["next"].is_null());

    let r = s
        .console(
            Method::POST,
            &format!("{base}/collections/faq/search"),
            Some(json!({"text": "forgot my password", "k": 1})),
        )
        .await;
    assert_eq!(r.json()["results"][0]["id"], "A-1");
    let r = s
        .console(
            Method::POST,
            &format!("{base}/collections/faq/search"),
            Some(json!({"text": "invoice", "filter": {"in_stock": false}})),
        )
        .await;
    assert_eq!(r.json()["results"][0]["id"], "A-3");

    let r = s
        .console(
            Method::POST,
            &format!("{base}/collections/faq/records"),
            Some(json!({"records": [{"id": "A-9", "text": "Contact support by chat"}]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let r = s
        .console(
            Method::GET,
            &format!("{base}/collections/faq/records/A-9"),
            None,
        )
        .await;
    assert_eq!(r.json()["metadata"]["text"], "Contact support by chat");
    assert_eq!(r.json()["vector"].as_array().unwrap().len(), 512);
    let r = s
        .console(
            Method::DELETE,
            &format!("{base}/collections/faq/records/A-9"),
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::OK);
    let r = s
        .console(
            Method::PATCH,
            &format!("{base}/collections/faq"),
            Some(json!({"description": "Help articles"})),
        )
        .await;
    assert_eq!(r.json()["description"], "Help articles");

    let usage = s
        .console(Method::GET, &format!("{base}/usage?days=7"), None)
        .await
        .json();
    assert_eq!(usage["days"].as_array().unwrap().len(), 7);
    assert!(usage["totals"]["searches"].as_i64().unwrap() >= 2);
    assert!(usage["totals"]["records_written"].as_i64().unwrap() >= 4);
    assert_eq!(usage["records"], 3);
    assert!(usage["storage_bytes"].as_u64().unwrap() > 0);

    let audit = s
        .console(Method::GET, &format!("{base}/audit"), None)
        .await
        .json();
    let actions: Vec<&str> = audit["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["action"].as_str().unwrap())
        .collect();
    for a in [
        "project.create",
        "key.create",
        "collection.create",
        "collection.import",
    ] {
        assert!(actions.contains(&a), "{a} in {actions:?}");
    }

    let r = s.console(Method::DELETE, &base, None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert_eq!(
        s.console(Method::GET, &base, None).await.status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn data_survives_restart_and_crash_repair() {
    let dir = tempfile::tempdir().unwrap();
    let (secret, public);
    {
        let mut s = Server::new(config(dir.path()));
        let keys = s.onboard("restart@example.com").await;
        secret = keys.1;
        public = keys.2;
        s.api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "products"})),
        )
        .await;
        s.api(
            &secret,
            Method::POST,
            "/v1/collections/products/records",
            Some(product_records()),
        )
        .await;
        s.state.usage.flush(&s.state.db);
        s.state.store.close_all();
    }
    // Simulate a crash between the file write and the change-log write.
    let db = rusqlite::Connection::open(dir.path().join("quanta.sqlite3")).unwrap();
    db.execute("DELETE FROM record_changes WHERE record_id = 'p5'", [])
        .unwrap();
    db.execute("INSERT INTO record_changes (collection_id, record_id, seq, deleted, changed_at) SELECT collection_id, 'ghost', 99, 0, 0 FROM record_changes LIMIT 1", []).unwrap();
    db.execute("UPDATE collections SET seq = 99", []).unwrap();
    drop(db);

    let s = Server::new(config(dir.path()));
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "water bottle", "k": 1})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    assert_eq!(r.json()["results"][0]["id"], "p5");
    let page = s
        .api(
            &public,
            Method::GET,
            "/v1/collections/products/changes?since=99",
            None,
        )
        .await
        .json();
    let ups: Vec<&str> = page["upserts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["id"].as_str().unwrap())
        .collect();
    let dels: Vec<&str> = page["deletes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d.as_str().unwrap())
        .collect();
    assert_eq!(ups, vec!["p5"], "repaired log re-announces the record");
    assert_eq!(dels, vec!["ghost"], "and retracts the phantom");
    let info = s
        .api(&secret, Method::GET, "/v1/collections/products", None)
        .await
        .json();
    assert_eq!(info["record_count"], 8);

    // Manual backups refuse a non-empty directory.
    let manual = dir.path().join("manual");
    assert_eq!(quanta_server::backup::write(&s.state, &manual).unwrap(), 1);
    assert!(quanta_server::backup::write(&s.state, &manual).is_err());
    drop(s);

    // Scheduled backups: one per interval, pruned to `keep`, restorable.
    let backups = dir.path().join("backups");
    let mut cfg = config(dir.path());
    cfg.backup.dir = Some(backups.clone());
    cfg.backup.keep = 1;
    let s = Server::new(cfg);
    let first = quanta_server::backup::run_if_due(&s.state)
        .unwrap()
        .expect("first backup is due");
    assert!(first.join("manifest.json").exists());
    assert!(
        quanta_server::backup::run_if_due(&s.state)
            .unwrap()
            .is_none(),
        "not due again within the interval"
    );
    // Make the existing backup look old, then the next run replaces it.
    let old = std::fs::File::options()
        .write(true)
        .open(first.join("manifest.json"))
        .unwrap();
    old.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(25 * 3600))
        .unwrap();
    drop(old);
    std::thread::sleep(std::time::Duration::from_millis(1100)); // distinct timestamped name
    let second = quanta_server::backup::run_if_due(&s.state)
        .unwrap()
        .expect("due after the interval");
    assert_eq!(quanta_server::backup::list(&backups), vec![second.clone()]);
    s.state.store.close_all();
    drop(s);

    // Restore into a fresh data directory and serve from it.
    let restored = tempfile::tempdir().unwrap();
    std::fs::copy(
        second.join("quanta.sqlite3"),
        restored.path().join("quanta.sqlite3"),
    )
    .unwrap();
    std::fs::create_dir_all(restored.path().join("collections")).unwrap();
    for f in std::fs::read_dir(second.join("collections")).unwrap() {
        let f = f.unwrap();
        std::fs::copy(
            f.path(),
            restored.path().join("collections").join(f.file_name()),
        )
        .unwrap();
    }
    let s = Server::new(config(restored.path()));
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "water bottle", "k": 1})),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    assert_eq!(r.json()["results"][0]["id"], "p5");
}

/// A stand-in for an OpenAI-compatible embedding server: deterministic vectors, request
/// validation and a failure switch.
async fn mock_embeddings() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use axum::{Json, routing::post};
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let c2 = calls.clone();
    let app = Router::new().route(
        "/v1/embeddings",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let calls = c2.clone();
            async move {
                calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if headers.get("authorization").and_then(|v| v.to_str().ok())
                    != Some("Bearer test-key")
                {
                    return (StatusCode::UNAUTHORIZED, Json(json!({"error": "bad key"})));
                }
                assert_eq!(body["model"], "mock-model");
                let inputs = body["input"].as_array().unwrap().clone();
                // Reverse order to check that the server sorts by index.
                let data: Vec<Value> = inputs
                    .iter()
                    .enumerate()
                    .rev()
                    .map(|(i, t)| {
                        let t = t.as_str().unwrap().to_lowercase();
                        let v = vec![
                            t.matches("shoe").count() as f32 + 0.01,
                            t.matches("jacket").count() as f32 + 0.01,
                            t.matches("bottle").count() as f32 + 0.01,
                            0.01,
                        ];
                        json!({"index": i, "embedding": v, "object": "embedding"})
                    })
                    .collect();
                (
                    StatusCode::OK,
                    Json(json!({"data": data, "model": "mock-model"})),
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}/v1"), calls)
}

#[tokio::test]
async fn openai_compatible_embedding_provider() {
    let (url, calls) = mock_embeddings().await;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.embedding.providers.push(EmbeddingProviderConfig {
        name: "mock".into(),
        kind: ProviderKind::Openai,
        dimensions: 4,
        label: Some("Mock model".into()),
        base_url: Some(url),
        model: Some("mock-model".into()),
        api_key: Some("test-key".into()),
        api_key_env: None,
        send_dimensions: false,
        batch_size: 3,
        timeout_secs: 5,
        query_prefix: Some("query: ".into()),
        document_prefix: None,
    });
    cfg.embedding.default_provider = "mock".into();
    cfg.validate().unwrap();
    let mut s = Server::new(cfg);
    let conf = s.call(Method::GET, "/api/config", &[], None).await.json();
    assert_eq!(conf["embedding_providers"].as_array().unwrap().len(), 2);
    let (_, secret, public) = s.onboard("emb@example.com").await;
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "products"})),
        )
        .await;
    assert_eq!(r.json()["embedding"]["provider"], "mock");
    assert_eq!(r.json()["dimension"], 4);
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/products/records",
            Some(product_records()),
        )
        .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.json());
    assert_eq!(
        calls.load(std::sync::atomic::Ordering::SeqCst),
        3,
        "8 texts in batches of 3"
    );
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/search",
            Some(json!({"text": "jacket", "k": 1})),
        )
        .await;
    assert_eq!(r.json()["results"][0]["id"], "p4");
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/embed",
            Some(json!({"texts": ["shoe"]})),
        )
        .await;
    assert_eq!(r.json()["embeddings"][0].as_array().unwrap().len(), 4);
    let r = s
        .api(
            &public,
            Method::POST,
            "/v1/collections/products/embed",
            Some(json!({"texts": ["shoe"], "purpose": "document"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn embedding_provider_failures_are_reported() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.embedding.providers.push(EmbeddingProviderConfig {
        name: "down".into(),
        kind: ProviderKind::Openai,
        dimensions: 4,
        label: None,
        base_url: Some("http://127.0.0.1:9/v1".into()),
        model: Some("m".into()),
        api_key: None,
        api_key_env: None,
        send_dimensions: false,
        batch_size: 8,
        timeout_secs: 1,
        query_prefix: None,
        document_prefix: None,
    });
    let mut s = Server::new(cfg);
    let (_, secret, _) = s.onboard("down@example.com").await;
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections",
            Some(json!({"name": "c", "embedding": "down"})),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED);
    let r = s
        .api(
            &secret,
            Method::POST,
            "/v1/collections/c/records",
            Some(json!({"records": [{"id": "1", "text": "x"}]})),
        )
        .await;
    assert_eq!(r.status, StatusCode::BAD_GATEWAY);
    assert_eq!(r.json()["error"]["code"], "embedding_failed");
}

/// A fake GitHub implementing the authorization-code + PKCE exchange.
async fn mock_github() -> String {
    use axum::{
        Json,
        extract::Form,
        routing::{get, post},
    };
    use std::collections::HashMap;
    let app = Router::new()
        .route(
            "/token",
            post(|Form(f): Form<HashMap<String, String>>| async move {
                assert_eq!(f["client_id"], "cid");
                assert_eq!(f["client_secret"], "csecret");
                assert_eq!(f["grant_type"], "authorization_code");
                assert!(f["code_verifier"].len() >= 43);
                if f["code"] == "good-code" {
                    Json(json!({"access_token": "gh-token", "token_type": "bearer"}))
                } else {
                    Json(json!({"error": "bad_verification_code"}))
                }
            }),
        )
        .route(
            "/user",
            get(|h: HeaderMap| async move {
                assert_eq!(h["authorization"], "Bearer gh-token");
                Json(json!({"id": 4242, "login": "octo", "name": "Octo Cat"}))
            }),
        )
        .route(
            "/emails",
            get(|| async {
                Json(json!([
                    {"email": "old@example.com", "primary": false, "verified": true},
                    {"email": "Octo@Example.com", "primary": true, "verified": true}
                ]))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn github_sign_in() {
    let gh = mock_github().await;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.auth.github = Some(OAuthProviderConfig {
        client_id: "cid".into(),
        client_secret: "csecret".into(),
        authorize_url: Some(format!("{gh}/authorize")),
        token_url: Some(format!("{gh}/token")),
        userinfo_url: Some(format!("{gh}/user")),
        emails_url: Some(format!("{gh}/emails")),
    });
    let s = Server::new(cfg);
    assert_eq!(
        s.call(Method::GET, "/api/config", &[], None).await.json()["oauth"]["github"],
        true
    );
    assert_eq!(
        s.call(Method::GET, "/api/auth/oauth/google/start", &[], None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    let r = s
        .call(Method::GET, "/api/auth/oauth/github/start", &[], None)
        .await;
    assert_eq!(r.status, StatusCode::SEE_OTHER);
    let location = url::Url::parse(r.headers[header::LOCATION].to_str().unwrap()).unwrap();
    let q: std::collections::HashMap<_, _> = location.query_pairs().into_owned().collect();
    assert_eq!(q["client_id"], "cid");
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(
        q["redirect_uri"],
        "http://localhost:8080/api/auth/oauth/github/callback"
    );
    let state = q["state"].clone();

    // Wrong state is rejected.
    let r = s
        .call(
            Method::GET,
            "/api/auth/oauth/github/callback?code=good-code&state=forged",
            &[],
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::SEE_OTHER);
    assert!(
        r.headers[header::LOCATION]
            .to_str()
            .unwrap()
            .starts_with("/login?error=")
    );

    let r = s
        .call(
            Method::GET,
            &format!("/api/auth/oauth/github/callback?code=good-code&state={state}"),
            &[],
            None,
        )
        .await;
    assert_eq!(r.status, StatusCode::SEE_OTHER);
    assert_eq!(r.headers[header::LOCATION], "/");
    let cookie = r.headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let me = s
        .call(
            Method::GET,
            "/api/auth/me",
            &[("cookie", &cookie), ("x-quanta-client", "console")],
            None,
        )
        .await
        .json();
    assert_eq!(me["user"]["email"], "octo@example.com");
    assert_eq!(me["user"]["email_verified"], true);
    assert_eq!(me["user"]["has_password"], false);
    // States are single use.
    let r = s
        .call(
            Method::GET,
            &format!("/api/auth/oauth/github/callback?code=good-code&state={state}"),
            &[],
            None,
        )
        .await;
    assert!(
        r.headers[header::LOCATION]
            .to_str()
            .unwrap()
            .starts_with("/login?error=")
    );
}

#[tokio::test]
async fn auth_endpoints_are_rate_limited() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.limits.auth_requests_per_minute = 3;
    let s = Server::new(cfg);
    let mut codes = Vec::new();
    for _ in 0..5 {
        let r = s
            .console(
                Method::POST,
                "/api/auth/login",
                Some(json!({"email": "x@example.com", "password": "whatever123"})),
            )
            .await;
        codes.push(r.status.as_u16());
    }
    assert_eq!(codes, vec![401, 401, 401, 429, 429]);
}

#[tokio::test]
async fn serves_console_with_spa_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let console = dir.path().join("console");
    std::fs::create_dir_all(console.join("assets")).unwrap();
    std::fs::write(
        console.join("index.html"),
        "<!doctype html><title>Console</title>",
    )
    .unwrap();
    std::fs::write(console.join("assets/app.js"), "console.log(1)").unwrap();
    let mut cfg = config(&dir.path().join("data"));
    cfg.server.console_dir = Some(console);
    let s = Server::new(cfg);
    for path in ["/", "/projects/abc/collections", "/verify-email?token=x"] {
        let r = s.call(Method::GET, path, &[], None).await;
        assert_eq!(r.status, StatusCode::OK, "{path}");
        assert!(String::from_utf8_lossy(&r.body).contains("Console"));
        assert!(r.headers.contains_key("content-security-policy"));
    }
    let r = s.call(Method::GET, "/assets/app.js", &[], None).await;
    assert!(
        r.headers[header::CACHE_CONTROL]
            .to_str()
            .unwrap()
            .contains("immutable")
    );
    assert_eq!(
        s.call(Method::GET, "/api/unknown", &[], None).await.status,
        StatusCode::NOT_FOUND
    );
}
