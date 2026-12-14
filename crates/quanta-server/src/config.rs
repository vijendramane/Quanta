//! Server configuration.
//!
//! Values come from (lowest to highest priority) built-in defaults, an optional TOML file
//! (`--config` / `QUANTA_CONFIG`) and environment variables prefixed with `QUANTA_`, where `__`
//! separates nesting levels: `QUANTA_SERVER__PUBLIC_URL`, `QUANTA_AUTH__GITHUB__CLIENT_SECRET`.
//! See `deploy/quanta.example.toml` for every option with comments.

use figment::Figment;
use figment::providers::{Env, Format, Serialized, Toml};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
#[derive(Default)]
pub struct Config {
    pub server: ServerConfig,
    pub storage: StorageConfig,
    pub auth: AuthConfig,
    pub email: EmailConfig,
    pub limits: LimitsConfig,
    pub embedding: EmbeddingConfig,
    pub sync: SyncConfig,
    pub log: LogConfig,
    pub metrics: MetricsConfig,
    pub backup: BackupConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ServerConfig {
    /// Address and port to listen on.
    pub bind: SocketAddr,
    /// The externally visible base URL of this server (used for links in emails, OAuth
    /// redirects and cookie security). No trailing slash.
    pub public_url: String,
    /// Directory with the built Console (`console/dist`). Not served when unset or missing.
    pub console_dir: Option<PathBuf>,
    /// Trust `X-Forwarded-For` / `X-Real-IP` for client addresses (set when behind a proxy).
    pub trust_proxy_headers: bool,
    /// Largest accepted request body for regular API calls.
    pub max_body_bytes: usize,
    /// Largest accepted file for Console data imports.
    pub max_import_bytes: usize,
    /// Requests running longer than this are aborted.
    pub request_timeout_secs: u64,
    /// Documentation linked from the Console.
    pub docs_url: String,
    /// Product website linked from the Console and emails (empty: not shown).
    pub website_url: String,
    /// Support address shown in the Console (empty: not shown).
    pub support_email: String,
}

/// Automatic backups taken by the running server (consistent, no downtime).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BackupConfig {
    /// Directory for backups; each run creates `quanta-backup-YYYYMMDD-HHMMSS` inside it.
    /// Unset: automatic backups are off.
    pub dir: Option<PathBuf>,
    /// Hours between backups.
    pub interval_hours: u64,
    /// How many backups to keep (older ones are deleted).
    pub keep: usize,
}

impl Default for BackupConfig {
    fn default() -> Self {
        BackupConfig {
            dir: None,
            interval_hours: 24,
            keep: 7,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct StorageConfig {
    /// Where the metadata database and all collection files live.
    pub data_dir: PathBuf,
    /// fsync each write request before answering (durable against power loss).
    pub sync_writes: bool,
    /// How often open collections are checkpointed (snapshot written, log emptied).
    pub checkpoint_interval_secs: u64,
    /// Compact a collection automatically when this share of its records is deleted.
    pub compact_deleted_ratio: f64,
    /// Collections not used for this long are closed to free memory (re-opened on demand).
    pub idle_close_secs: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AuthConfig {
    /// Allow new accounts to sign up.
    pub allow_signup: bool,
    /// Require a verified email address before projects can be created.
    pub require_email_verification: bool,
    pub password_min_length: usize,
    pub session_ttl_hours: u64,
    /// Restrict sign-ups to these email domains (empty: any domain).
    pub allowed_email_domains: Vec<String>,
    pub google: Option<OAuthProviderConfig>,
    pub github: Option<OAuthProviderConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OAuthProviderConfig {
    pub client_id: String,
    pub client_secret: String,
    /// Override the provider's endpoints (only needed for testing or enterprise installs).
    #[serde(default)]
    pub authorize_url: Option<String>,
    #[serde(default)]
    pub token_url: Option<String>,
    #[serde(default)]
    pub userinfo_url: Option<String>,
    #[serde(default)]
    pub emails_url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EmailMode {
    /// Write emails to the log (development, or when no provider is configured).
    Log,
    /// Send through an SMTP server.
    Smtp,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct EmailConfig {
    pub mode: EmailMode,
    /// Sender, e.g. `Quanta <no-reply@example.com>`.
    pub from: String,
    /// `smtps://user:password@smtp.example.com:465` or `smtp://...:587` (STARTTLS).
    pub smtp_url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LimitsConfig {
    pub max_projects_per_user: u64,
    pub max_collections_per_project: u64,
    pub max_records_per_collection: u64,
    pub max_storage_bytes_per_project: u64,
    pub max_keys_per_project: u64,
    pub max_batch_records: usize,
    pub max_k: usize,
    pub max_dimension: usize,
    pub max_text_bytes: usize,
    pub max_metadata_bytes: usize,
    /// Requests per minute allowed for each API key.
    pub api_requests_per_minute: u32,
    /// Login / sign-up / reset attempts per minute per client address.
    pub auth_requests_per_minute: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct EmbeddingConfig {
    /// Provider used when a collection is created with `embedding: "default"`.
    pub default_provider: String,
    pub providers: Vec<EmbeddingProviderConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    /// Built-in lexical hashing embedder: offline, no model, identical in every SDK.
    Hash,
    /// Any server exposing the OpenAI `/embeddings` API (OpenAI, Azure, Together, Jina,
    /// Ollama, Hugging Face Text Embeddings Inference, Infinity, vLLM, ...).
    Openai,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmbeddingProviderConfig {
    /// Name collections refer to.
    pub name: String,
    pub kind: ProviderKind,
    /// Output dimension.
    pub dimensions: usize,
    /// Human description shown in the Console.
    #[serde(default)]
    pub label: Option<String>,
    /// For `openai`: base URL ending in `/v1` (the `/embeddings` path is appended).
    #[serde(default)]
    pub base_url: Option<String>,
    /// For `openai`: model name sent to the API.
    #[serde(default)]
    pub model: Option<String>,
    /// For `openai`: API key. Prefer `api_key_env`.
    #[serde(default)]
    pub api_key: Option<String>,
    /// For `openai`: name of the environment variable holding the API key.
    #[serde(default)]
    pub api_key_env: Option<String>,
    /// For `openai`: send `dimensions` in requests (models with adjustable output size).
    #[serde(default)]
    pub send_dimensions: bool,
    #[serde(default = "default_batch")]
    pub batch_size: usize,
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
    /// Text prepended to search queries (some models, e.g. BGE/E5, expect an instruction).
    #[serde(default)]
    pub query_prefix: Option<String>,
    /// Text prepended to stored documents.
    #[serde(default)]
    pub document_prefix: Option<String>,
}

fn default_batch() -> usize {
    64
}
fn default_timeout() -> u64 {
    30
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SyncConfig {
    /// Most changes returned by one `/changes` call.
    pub max_changes_per_page: usize,
    /// Deleted-record markers are kept this long; devices offline for longer re-download.
    pub tombstone_retention_days: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LogConfig {
    /// `json` (production) or `pretty` (development).
    pub format: String,
    /// Filter, e.g. `info` or `quanta_server=debug,tower_http=info`.
    pub level: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MetricsConfig {
    pub enabled: bool,
    /// If set, `/metrics` requires `Authorization: Bearer <token>`.
    pub token: Option<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        ServerConfig {
            bind: "0.0.0.0:8080".parse().expect("valid address"),
            public_url: "http://localhost:8080".into(),
            console_dir: None,
            trust_proxy_headers: false,
            max_body_bytes: 16 * 1024 * 1024,
            max_import_bytes: 200 * 1024 * 1024,
            request_timeout_secs: 120,
            docs_url: "https://vijendramane.github.io/Quanta/docs/".into(),
            website_url: "https://vijendramane.github.io/Quanta/".into(),
            support_email: String::new(),
        }
    }
}

impl Default for StorageConfig {
    fn default() -> Self {
        StorageConfig {
            data_dir: PathBuf::from("./data"),
            sync_writes: true,
            checkpoint_interval_secs: 300,
            compact_deleted_ratio: 0.25,
            idle_close_secs: 3600,
        }
    }
}

impl Default for AuthConfig {
    fn default() -> Self {
        AuthConfig {
            allow_signup: true,
            require_email_verification: true,
            password_min_length: 10,
            session_ttl_hours: 24 * 30,
            allowed_email_domains: Vec::new(),
            google: None,
            github: None,
        }
    }
}

impl Default for EmailConfig {
    fn default() -> Self {
        EmailConfig {
            mode: EmailMode::Log,
            from: "Quanta <no-reply@localhost>".into(),
            smtp_url: None,
        }
    }
}

impl Default for LimitsConfig {
    fn default() -> Self {
        LimitsConfig {
            max_projects_per_user: 10,
            max_collections_per_project: 25,
            max_records_per_collection: 2_000_000,
            max_storage_bytes_per_project: 10 * 1024 * 1024 * 1024,
            max_keys_per_project: 50,
            max_batch_records: 1000,
            max_k: 1000,
            max_dimension: 4096,
            max_text_bytes: 32 * 1024,
            max_metadata_bytes: 64 * 1024,
            api_requests_per_minute: 1200,
            auth_requests_per_minute: 20,
        }
    }
}

impl Default for EmbeddingConfig {
    fn default() -> Self {
        EmbeddingConfig {
            default_provider: "builtin".into(),
            providers: vec![EmbeddingProviderConfig {
                name: "builtin".into(),
                kind: ProviderKind::Hash,
                dimensions: 512,
                label: Some("Built-in keyword embedder (offline, no model)".into()),
                base_url: None,
                model: None,
                api_key: None,
                api_key_env: None,
                send_dimensions: false,
                batch_size: default_batch(),
                timeout_secs: default_timeout(),
                query_prefix: None,
                document_prefix: None,
            }],
        }
    }
}

impl Default for SyncConfig {
    fn default() -> Self {
        SyncConfig {
            max_changes_per_page: 500,
            tombstone_retention_days: 30,
        }
    }
}

impl Default for LogConfig {
    fn default() -> Self {
        LogConfig {
            format: "pretty".into(),
            level: "info,tower_http=info".into(),
        }
    }
}

impl Default for MetricsConfig {
    fn default() -> Self {
        MetricsConfig {
            enabled: true,
            token: None,
        }
    }
}

impl Config {
    /// Load configuration from defaults, an optional TOML file and `QUANTA_*` variables.
    pub fn load(file: Option<&Path>) -> Result<Config, String> {
        let mut fig = Figment::from(Serialized::defaults(Config::default()));
        if let Some(path) = file {
            if !path.exists() {
                return Err(format!(
                    "configuration file {} does not exist",
                    path.display()
                ));
            }
            fig = fig.merge(Toml::file(path));
        }
        fig = fig.merge(
            Env::prefixed("QUANTA_")
                // Not server options: the config file path, and settings the Docker Compose
                // setup reads from the same .env file.
                .ignore(&["CONFIG", "DOMAIN", "IMAGE"])
                .split("__")
                .map(|k| k.as_str().to_ascii_lowercase().into()),
        );
        let cfg: Config = fig.extract().map_err(|e| e.to_string())?;
        cfg.validate()?;
        Ok(cfg)
    }

    /// Check values that serde cannot.
    pub fn validate(&self) -> Result<(), String> {
        let url = url::Url::parse(&self.server.public_url)
            .map_err(|e| format!("server.public_url is not a valid URL: {e}"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("server.public_url must start with http:// or https://".into());
        }
        if self.server.public_url.ends_with('/') {
            return Err("server.public_url must not end with '/'".into());
        }
        if self.backup.interval_hours == 0 || self.backup.keep == 0 {
            return Err("backup.interval_hours and backup.keep must be at least 1".into());
        }
        if self.auth.password_min_length < 8 {
            return Err("auth.password_min_length must be at least 8".into());
        }
        if self.email.mode == EmailMode::Smtp && self.email.smtp_url.is_none() {
            return Err("email.mode = \"smtp\" requires email.smtp_url".into());
        }
        if self.embedding.providers.is_empty() {
            return Err("at least one embedding provider must be configured".into());
        }
        let mut names = std::collections::HashSet::new();
        for p in &self.embedding.providers {
            if !names.insert(p.name.as_str()) {
                return Err(format!("embedding provider {:?} is defined twice", p.name));
            }
            if !valid_name(&p.name) {
                return Err(format!(
                    "embedding provider name {:?} must be 1-64 characters of a-z, 0-9, '-' or '_'",
                    p.name
                ));
            }
            if p.dimensions == 0 || p.dimensions > self.limits.max_dimension {
                return Err(format!(
                    "embedding provider {:?}: dimensions must be 1..={}",
                    p.name, self.limits.max_dimension
                ));
            }
            if p.kind == ProviderKind::Openai && (p.base_url.is_none() || p.model.is_none()) {
                return Err(format!(
                    "embedding provider {:?} (kind openai) needs base_url and model",
                    p.name
                ));
            }
            if p.batch_size == 0 {
                return Err(format!(
                    "embedding provider {:?}: batch_size must be > 0",
                    p.name
                ));
            }
        }
        if !names.contains(self.embedding.default_provider.as_str()) {
            return Err(format!(
                "embedding.default_provider {:?} is not one of the configured providers",
                self.embedding.default_provider
            ));
        }
        if !(0.0..=1.0).contains(&self.storage.compact_deleted_ratio) {
            return Err("storage.compact_deleted_ratio must be between 0 and 1".into());
        }
        if self.sync.max_changes_per_page == 0 {
            return Err("sync.max_changes_per_page must be > 0".into());
        }
        if !matches!(self.log.format.as_str(), "json" | "pretty") {
            return Err("log.format must be \"json\" or \"pretty\"".into());
        }
        Ok(())
    }

    /// Whether cookies must be marked `Secure`.
    pub fn https(&self) -> bool {
        self.server.public_url.starts_with("https://")
    }

    pub fn sqlite_path(&self) -> PathBuf {
        self.storage.data_dir.join("quanta.sqlite3")
    }

    pub fn collections_dir(&self) -> PathBuf {
        self.storage.data_dir.join("collections")
    }
}

/// Names for collections and providers: lowercase letters, digits, `-` and `_`, 1-64 chars,
/// starting with a letter or digit.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        && name.as_bytes()[0].is_ascii_alphanumeric()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid() {
        Config::default().validate().unwrap();
    }

    #[test]
    fn names() {
        assert!(valid_name("products"));
        assert!(valid_name("help-articles_v2"));
        assert!(!valid_name(""));
        assert!(!valid_name("-x"));
        assert!(!valid_name("Products"));
        assert!(!valid_name("a b"));
        assert!(!valid_name(&"a".repeat(65)));
    }

    #[test]
    fn rejects_bad_values() {
        let mut c = Config::default();
        c.server.public_url = "localhost".into();
        assert!(c.validate().is_err());
        let mut c = Config::default();
        c.embedding.default_provider = "nope".into();
        assert!(c.validate().is_err());
        let mut c = Config::default();
        c.email.mode = EmailMode::Smtp;
        assert!(c.validate().is_err());
    }
}
