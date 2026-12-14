//! Shared application state.

use crate::config::Config;
use crate::db::Db;
use crate::embed::Embedder;
use crate::mail::Mailer;
use crate::store::Store;
use crate::telemetry::{Metrics, RateLimiter, Usage};
use std::sync::Arc;
use std::time::Instant;

pub struct App {
    pub cfg: Arc<Config>,
    pub db: Db,
    pub store: Arc<Store>,
    pub embedder: Embedder,
    pub mailer: Mailer,
    pub rate: RateLimiter,
    pub usage: Usage,
    pub metrics: Metrics,
    pub started: Instant,
    pub http: reqwest::Client,
}

pub type AppState = Arc<App>;

impl App {
    pub fn new(cfg: Config) -> Result<AppState, String> {
        let cfg = Arc::new(cfg);
        std::fs::create_dir_all(&cfg.storage.data_dir).map_err(|e| {
            format!(
                "cannot create data directory {}: {e}",
                cfg.storage.data_dir.display()
            )
        })?;
        let db = Db::open(&cfg.sqlite_path(), 8)?;
        let store = Arc::new(
            Store::new(cfg.clone(), db.clone())
                .map_err(|e| format!("cannot create collections directory: {e}"))?,
        );
        let embedder = Embedder::new(&cfg.embedding.providers, &cfg.embedding.default_provider)?;
        let mailer = Mailer::new(&cfg.email)?;
        let http = reqwest::Client::builder()
            .user_agent(concat!("quanta-server/", env!("CARGO_PKG_VERSION")))
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Arc::new(App {
            cfg,
            db,
            store,
            embedder,
            mailer,
            rate: RateLimiter::default(),
            usage: Usage::default(),
            metrics: Metrics::default(),
            started: Instant::now(),
            http,
        }))
    }

    /// Record an audit event (best effort).
    pub async fn audit(
        &self,
        project_id: Option<&str>,
        user_id: Option<&str>,
        action: &str,
        detail: &str,
        ip: &str,
    ) {
        let (p, u, a, d, i) = (
            project_id.map(str::to_string),
            user_id.map(str::to_string),
            action.to_string(),
            detail.to_string(),
            ip.to_string(),
        );
        let r = self
            .db
            .call(move |c| {
                c.execute(
                    "INSERT INTO audit_events (project_id, user_id, action, detail, ip, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    rusqlite::params![p, u, a, d, i, crate::db::now()],
                )?;
                Ok(())
            })
            .await;
        if let Err(e) = r {
            tracing::warn!("audit write failed: {}", e.message);
        }
    }
}
