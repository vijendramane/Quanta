//! # Quanta
//!
//! A tiny embedded vector database for edge devices — phones, Raspberry Pis
//! and browsers.
//!
//! * **HNSW** graph index for fast approximate nearest-neighbour search.
//! * **Product quantization** compresses vectors ~8–32x; search walks the
//!   graph on compressed codes and re-ranks with full vectors.
//! * **Single-file storage** with memory-mapped vectors, a write-ahead log
//!   and crash recovery.
//! * **Metadata filters** (`{"year": {"$gte": 2020}}`) applied during search.
//! * **SIMD** kernels for AVX2, NEON and WebAssembly SIMD128.
//! * Runs in the browser via WebAssembly and in Python via PyO3.
//!
//! ```
//! use quanta::{Config, Database, Filter, Metric, SearchOptions};
//! use serde_json::json;
//!
//! let mut db = Database::in_memory(Config::new(3, Metric::Cosine))?;
//! db.upsert("a", &[1.0, 0.0, 0.0], Some(json!({"kind": "x"})))?;
//! db.upsert("b", &[0.0, 1.0, 0.0], Some(json!({"kind": "y"})))?;
//! db.upsert("c", &[0.9, 0.1, 0.0], Some(json!({"kind": "y"})))?;
//!
//! let hits = db.search(&[1.0, 0.0, 0.0], &SearchOptions::new(2))?;
//! assert_eq!(hits[0].id, "a");
//!
//! let only_y = SearchOptions::new(1).filter(Filter::parse(&json!({"kind": "y"}))?);
//! assert_eq!(db.search(&[1.0, 0.0, 0.0], &only_y)?[0].id, "c");
//! # Ok::<(), quanta::Error>(())
//! ```

#![warn(missing_docs)]

pub mod config;
mod database;
pub mod distance;
pub mod embed;
mod error;
pub mod filter;
pub mod hnsw;
pub mod pq;
pub mod rng;
pub mod storage;

pub use config::{Config, HnswConfig, PqConfig, SearchConfig, StorageConfig};
pub use database::{Database, MAX_ID_LEN, Record, SearchOptions, SearchResult, Stats};
pub use distance::Metric;
pub use embed::HashEmbedder;
pub use error::{Error, Result};
pub use filter::Filter;
