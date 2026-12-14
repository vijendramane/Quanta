//! Embedding providers: turn text into vectors.
//!
//! Each collection remembers which provider (and model) produced its vectors, so queries are
//! always embedded the same way as the stored documents.

use crate::config::{EmbeddingProviderConfig, ProviderKind};
use crate::error::{ApiError, ApiResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

/// What a collection stores about its embedding model.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingSpec {
    pub provider: String,
    pub kind: String,
    pub model: String,
    pub dimensions: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purpose {
    Query,
    Document,
}

pub struct Provider {
    pub config: EmbeddingProviderConfig,
    api_key: Option<String>,
    hash: Option<quanta::HashEmbedder>,
}

impl Provider {
    pub fn spec(&self) -> EmbeddingSpec {
        EmbeddingSpec {
            provider: self.config.name.clone(),
            kind: match self.config.kind {
                ProviderKind::Hash => "hash".into(),
                ProviderKind::Openai => "openai".into(),
            },
            model: match self.config.kind {
                ProviderKind::Hash => format!("quanta-hash-v1-{}", self.config.dimensions),
                ProviderKind::Openai => self.config.model.clone().unwrap_or_default(),
            },
            dimensions: self.config.dimensions,
        }
    }
}

/// All configured providers plus a shared HTTP client.
pub struct Embedder {
    providers: HashMap<String, Arc<Provider>>,
    order: Vec<String>,
    pub default_provider: String,
    http: reqwest::Client,
}

#[derive(Serialize)]
pub struct ProviderInfo {
    pub name: String,
    pub label: String,
    pub kind: String,
    pub model: String,
    pub dimensions: usize,
    /// Whether SDKs can embed queries on the device (no network needed).
    pub on_device: bool,
    pub default: bool,
}

impl Embedder {
    pub fn new(
        providers: &[EmbeddingProviderConfig],
        default_provider: &str,
    ) -> Result<Embedder, String> {
        let mut map = HashMap::new();
        let mut order = Vec::new();
        for p in providers {
            let api_key = match (&p.api_key, &p.api_key_env) {
                (Some(k), _) => Some(k.clone()),
                (None, Some(var)) => Some(std::env::var(var).map_err(|_| {
                    format!(
                        "embedding provider {:?}: environment variable {var} is not set",
                        p.name
                    )
                })?),
                (None, None) => None,
            };
            let hash =
                (p.kind == ProviderKind::Hash).then(|| quanta::HashEmbedder::new(p.dimensions));
            order.push(p.name.clone());
            map.insert(
                p.name.clone(),
                Arc::new(Provider {
                    config: p.clone(),
                    api_key,
                    hash,
                }),
            );
        }
        let http = reqwest::Client::builder()
            .user_agent(concat!("quanta-server/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Embedder {
            providers: map,
            order,
            default_provider: default_provider.to_string(),
            http,
        })
    }

    pub fn get(&self, name: &str) -> Option<Arc<Provider>> {
        let name = if name == "default" {
            self.default_provider.as_str()
        } else {
            name
        };
        self.providers.get(name).cloned()
    }

    pub fn list(&self) -> Vec<ProviderInfo> {
        self.order
            .iter()
            .map(|n| {
                let p = &self.providers[n];
                let s = p.spec();
                ProviderInfo {
                    name: p.config.name.clone(),
                    label: p.config.label.clone().unwrap_or_else(|| s.model.clone()),
                    kind: s.kind,
                    model: s.model,
                    dimensions: s.dimensions,
                    on_device: p.config.kind == ProviderKind::Hash,
                    default: *n == self.default_provider,
                }
            })
            .collect()
    }

    /// The provider matching a collection's stored spec, or an error explaining the mismatch.
    pub fn for_spec(&self, spec: &EmbeddingSpec) -> ApiResult<Arc<Provider>> {
        let p = self.providers.get(&spec.provider).ok_or_else(|| {
            ApiError::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                "embedding_unavailable",
                format!(
                    "this collection's embedding provider {:?} is not configured on the server",
                    spec.provider
                ),
            )
        })?;
        let current = p.spec();
        if current.model != spec.model || current.dimensions != spec.dimensions {
            return Err(ApiError::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                "embedding_unavailable",
                format!(
                    "embedding provider {:?} now serves {} ({} dims) but this collection was built with {} ({} dims)",
                    spec.provider, current.model, current.dimensions, spec.model, spec.dimensions
                ),
            ));
        }
        Ok(p.clone())
    }

    /// Embed `texts` with `provider`.
    pub async fn embed(
        &self,
        provider: &Provider,
        texts: &[String],
        purpose: Purpose,
    ) -> ApiResult<Vec<Vec<f32>>> {
        let prefix = match purpose {
            Purpose::Query => provider.config.query_prefix.as_deref(),
            Purpose::Document => provider.config.document_prefix.as_deref(),
        };
        let prepared: Vec<String> = texts
            .iter()
            .map(|t| match prefix {
                Some(p) => format!("{p}{t}"),
                None => t.clone(),
            })
            .collect();
        match provider.config.kind {
            ProviderKind::Hash => {
                let h = provider.hash.as_ref().expect("hash embedder present");
                Ok(prepared.iter().map(|t| h.embed(t)).collect())
            }
            ProviderKind::Openai => {
                let mut out = Vec::with_capacity(prepared.len());
                for chunk in prepared.chunks(provider.config.batch_size) {
                    out.extend(self.openai_batch(provider, chunk).await?);
                }
                Ok(out)
            }
        }
    }

    async fn openai_batch(&self, p: &Provider, input: &[String]) -> ApiResult<Vec<Vec<f32>>> {
        #[derive(Deserialize)]
        struct Resp {
            data: Vec<Item>,
        }
        #[derive(Deserialize)]
        struct Item {
            index: usize,
            embedding: Vec<f32>,
        }
        let base = p
            .config
            .base_url
            .as_deref()
            .unwrap_or_default()
            .trim_end_matches('/');
        let url = format!("{base}/embeddings");
        let mut body = serde_json::json!({
            "model": p.config.model,
            "input": input,
            "encoding_format": "float",
        });
        if p.config.send_dimensions {
            body["dimensions"] = p.config.dimensions.into();
        }
        let mut attempt = 0;
        loop {
            attempt += 1;
            let mut req = self
                .http
                .post(&url)
                .timeout(Duration::from_secs(p.config.timeout_secs))
                .json(&body);
            if let Some(key) = &p.api_key {
                req = req.bearer_auth(key);
            }
            let result = req.send().await;
            let retryable = match &result {
                Err(e) => e.is_timeout() || e.is_connect(),
                Ok(r) => r.status().as_u16() == 429 || r.status().is_server_error(),
            };
            if retryable && attempt < 4 {
                tokio::time::sleep(Duration::from_millis(250 * (1 << attempt))).await;
                continue;
            }
            let resp = result.map_err(|e| {
                tracing::warn!(provider = %p.config.name, "embedding request failed: {e}");
                ApiError::upstream(format!(
                    "embedding provider {:?} is unreachable",
                    p.config.name
                ))
            })?;
            let status = resp.status();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                tracing::warn!(provider = %p.config.name, %status, "embedding provider error: {}", truncate(&text, 500));
                return Err(ApiError::upstream(format!(
                    "embedding provider {:?} returned HTTP {}",
                    p.config.name,
                    status.as_u16()
                )));
            }
            let mut parsed: Resp = resp.json().await.map_err(|e| {
                ApiError::upstream(format!(
                    "embedding provider {:?} returned an unexpected response: {e}",
                    p.config.name
                ))
            })?;
            if parsed.data.len() != input.len() {
                return Err(ApiError::upstream(format!(
                    "embedding provider {:?} returned {} vectors for {} inputs",
                    p.config.name,
                    parsed.data.len(),
                    input.len()
                )));
            }
            parsed.data.sort_by_key(|d| d.index);
            for d in &parsed.data {
                if d.embedding.len() != p.config.dimensions {
                    return Err(ApiError::upstream(format!(
                        "embedding provider {:?} returned {} dimensions, expected {} (check `dimensions` in the configuration)",
                        p.config.name,
                        d.embedding.len(),
                        p.config.dimensions
                    )));
                }
            }
            return Ok(parsed.data.into_iter().map(|d| d.embedding).collect());
        }
    }
}

fn truncate(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}
