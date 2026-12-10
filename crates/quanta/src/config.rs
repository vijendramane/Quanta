//! Database configuration.
//!
//! Every field except `dim` has a default, so the smallest valid JSON config is
//! `{"dim": 384}`. Configs (de)serialise with serde, which is how the
//! WebAssembly and Python bindings pass them in.

use serde::{Deserialize, Serialize};

use crate::distance::Metric;
use crate::error::{Error, Result};

/// Full configuration of a database.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Vector dimension. Required, fixed for the lifetime of the database.
    pub dim: usize,
    /// Distance metric. Fixed for the lifetime of the database.
    #[serde(default = "default_metric")]
    pub metric: Metric,
    /// Graph index parameters.
    #[serde(default)]
    pub hnsw: HnswConfig,
    /// Product-quantization (compression) parameters.
    #[serde(default)]
    pub pq: PqConfig,
    /// Query-time behaviour.
    #[serde(default)]
    pub search: SearchConfig,
    /// File storage behaviour (ignored for in-memory databases).
    #[serde(default)]
    pub storage: StorageConfig,
    /// Seed for every random choice, making builds reproducible.
    #[serde(default = "default_seed")]
    pub seed: u64,
}

/// HNSW graph parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct HnswConfig {
    /// Links per node (layer 0 gets twice as many). Higher = better recall, more memory. 4..=128.
    pub m: usize,
    /// Candidate list size while building. Higher = better graph, slower inserts.
    pub ef_construction: usize,
    /// Default candidate list size while searching. Higher = better recall, slower queries.
    pub ef_search: usize,
}

impl Default for HnswConfig {
    fn default() -> Self {
        Self {
            m: 16,
            ef_construction: 200,
            ef_search: 128,
        }
    }
}

/// Product-quantization parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct PqConfig {
    /// Enable compression. When enabled, search traverses the graph using
    /// compact PQ codes and re-ranks the best candidates with full vectors.
    pub enabled: bool,
    /// Number of sub-spaces (bytes per compressed vector). Must divide `dim`.
    /// `None` picks one automatically: 2 dimensions per sub-space when possible,
    /// i.e. 8x smaller than `f32` vectors with near-exact ranking. Use `dim / 4`
    /// (16x) or `dim / 8` (32x) to save more memory at some cost in recall.
    pub subspaces: Option<usize>,
    /// Centroids per sub-space, 2..=256.
    pub centroids: usize,
    /// Train automatically once this many vectors are stored.
    pub train_after: usize,
    /// Maximum number of vectors sampled for training.
    pub sample_size: usize,
    /// k-means iterations.
    pub iterations: usize,
}

impl Default for PqConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            subspaces: None,
            centroids: 256,
            train_after: 5_000,
            sample_size: 10_000,
            iterations: 20,
        }
    }
}

/// Query-time parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct SearchConfig {
    /// Collections (or filtered subsets) with at most this many vectors are
    /// searched exhaustively, which is both exact and faster at that size.
    pub exact_threshold: usize,
    /// With PQ, collect at least `k * rerank_factor` candidates (and at least
    /// `ef`) and re-rank them all with full vectors. `0` disables re-ranking (fastest, least accurate).
    pub rerank_factor: usize,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self {
            exact_threshold: 2_048,
            rerank_factor: 8,
        }
    }
}

/// Durability and file-handling parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct StorageConfig {
    /// `fsync` the write-ahead log after every write (survives power loss, slower).
    /// When `false`, writes survive a process crash and are made durable by `flush()`.
    pub sync_every_write: bool,
    /// Write a new snapshot automatically when the log grows beyond this many bytes.
    pub checkpoint_bytes: u64,
    /// Memory-map full-precision vectors from the file instead of loading them into RAM.
    pub mmap: bool,
    /// Verify checksums when opening a file.
    pub verify_checksums: bool,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            sync_every_write: false,
            checkpoint_bytes: 64 * 1024 * 1024,
            mmap: true,
            verify_checksums: true,
        }
    }
}

fn default_metric() -> Metric {
    Metric::Cosine
}

fn default_seed() -> u64 {
    0x5155_414E_5441 // "QUANTA"
}

impl Config {
    /// A config with defaults for everything except dimension and metric.
    pub fn new(dim: usize, metric: Metric) -> Self {
        Self {
            dim,
            metric,
            hnsw: HnswConfig::default(),
            pq: PqConfig::default(),
            search: SearchConfig::default(),
            storage: StorageConfig::default(),
            seed: default_seed(),
        }
    }

    /// Parse from JSON text.
    pub fn from_json(text: &str) -> Result<Self> {
        let c: Config =
            serde_json::from_str(text).map_err(|e| Error::InvalidConfig(e.to_string()))?;
        c.validate()?;
        Ok(c)
    }

    /// Serialise to JSON text.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("config serialises")
    }

    /// Effective number of PQ sub-spaces.
    pub fn pq_subspaces(&self) -> usize {
        self.pq
            .subspaces
            .unwrap_or_else(|| crate::pq::auto_subspaces(self.dim))
    }

    /// Check every value is in range.
    pub fn validate(&self) -> Result<()> {
        let bad = |m: String| Err(Error::InvalidConfig(m));
        if self.dim == 0 || self.dim > 65_536 {
            return bad(format!("dim must be between 1 and 65536, got {}", self.dim));
        }
        if !(2..=128).contains(&self.hnsw.m) {
            return bad(format!(
                "hnsw.m must be between 2 and 128, got {}",
                self.hnsw.m
            ));
        }
        if self.hnsw.ef_construction == 0 || self.hnsw.ef_search == 0 {
            return bad("hnsw.ef_construction and hnsw.ef_search must be positive".into());
        }
        if self.pq.enabled {
            let m = self.pq_subspaces();
            if m == 0 || !self.dim.is_multiple_of(m) {
                return bad(format!("pq.subspaces ({m}) must divide dim ({})", self.dim));
            }
            if !(2..=256).contains(&self.pq.centroids) {
                return bad(format!(
                    "pq.centroids must be between 2 and 256, got {}",
                    self.pq.centroids
                ));
            }
            if self.pq.train_after < 2 || self.pq.sample_size < 2 {
                return bad("pq.train_after and pq.sample_size must be at least 2".into());
            }
            if self.pq.iterations == 0 {
                return bad("pq.iterations must be positive".into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimal_json() {
        let c = Config::from_json(r#"{"dim": 384}"#).unwrap();
        assert_eq!(c.metric, Metric::Cosine);
        assert_eq!(c.hnsw.m, 16);
        assert_eq!(c.pq_subspaces(), 192);
    }

    #[test]
    fn partial_nested_json() {
        let c = Config::from_json(
            r#"{"dim": 64, "metric": "l2", "hnsw": {"m": 8}, "pq": {"enabled": false}}"#,
        )
        .unwrap();
        assert_eq!(c.metric, Metric::L2);
        assert_eq!(c.hnsw.m, 8);
        assert_eq!(c.hnsw.ef_search, 128);
        assert!(!c.pq.enabled);
    }

    #[test]
    fn rejects_invalid() {
        assert!(Config::from_json(r#"{"dim": 0}"#).is_err());
        assert!(Config::from_json(r#"{"dim": 10, "pq": {"subspaces": 3}}"#).is_err());
        assert!(Config::from_json(r#"{"dim": 10, "hnsw": {"m": 1}}"#).is_err());
        assert!(Config::from_json(r#"{"dim": 10, "typo": 1}"#).is_err());
        assert!(Config::from_json(r#"{"dim": 10, "metric": "hamming"}"#).is_err());
    }

    #[test]
    fn roundtrip() {
        let c = Config::new(32, Metric::Dot);
        assert_eq!(Config::from_json(&c.to_json()).unwrap(), c);
    }
}
