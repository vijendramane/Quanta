//! WebAssembly bindings for Quanta.
//!
//! ```js
//! import init, { Quanta, embedText } from "./pkg/quanta_wasm.js";
//! await init();
//! const db = new Quanta({ dim: 256, metric: "cosine" });
//! db.upsert("doc-1", embedText("hello world", 256), { lang: "en" });
//! const hits = db.search(embedText("hello", 256), 5, { filter: { lang: "en" } });
//! const bytes = db.toBytes();            // persist anywhere (IndexedDB, download, ...)
//! const again = Quanta.fromBytes(bytes); // byte-compatible with native .qdb files
//! ```

use quanta::{Config, Database, Filter, HashEmbedder, SearchOptions};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

fn js_err(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}

fn to_js<T: Serialize>(v: &T) -> Result<JsValue, JsError> {
    // json_compatible: maps become plain objects, 64-bit ints become numbers.
    v.serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(js_err)
}

/// Convert through `serde_json::Value` so `deny_unknown_fields` is enforced
/// (serde-wasm-bindgen only reads the fields a struct asks for, silently
/// ignoring typos such as `trainAfter`).
fn strict_from_js<T: serde::de::DeserializeOwned>(v: JsValue, what: &str) -> Result<T, JsError> {
    let json: Value =
        serde_wasm_bindgen::from_value(v).map_err(|e| js_err(format!("invalid {what}: {e}")))?;
    serde_json::from_value(json).map_err(|e| js_err(format!("invalid {what}: {e}")))
}

fn metadata_from_js(v: JsValue) -> Result<Option<Value>, JsError> {
    if v.is_undefined() || v.is_null() {
        return Ok(None);
    }
    let value: Value = serde_wasm_bindgen::from_value(v).map_err(js_err)?;
    Ok(Some(value))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsSearchOptions {
    filter: Option<Value>,
    ef: Option<usize>,
    exact: Option<bool>,
    include_metadata: Option<bool>,
}

/// A vector database living in WebAssembly memory.
#[wasm_bindgen]
pub struct Quanta {
    db: Database,
}

#[wasm_bindgen]
impl Quanta {
    /// Create an empty database. `config` is an object such as
    /// `{ dim: 384, metric: "cosine", hnsw: { m: 16 }, pq: { enabled: true } }`.
    #[wasm_bindgen(constructor)]
    pub fn new(config: JsValue) -> Result<Quanta, JsError> {
        let config: Config = strict_from_js(config, "configuration")?;
        Ok(Quanta {
            db: Database::in_memory(config).map_err(js_err)?,
        })
    }

    /// Load a database from bytes produced by `toBytes()` or a native `.qdb` file.
    #[wasm_bindgen(js_name = fromBytes)]
    pub fn from_bytes(bytes: &[u8]) -> Result<Quanta, JsError> {
        Ok(Quanta {
            db: Database::from_bytes(bytes).map_err(js_err)?,
        })
    }

    /// Serialise the whole database to a `Uint8Array`.
    #[wasm_bindgen(js_name = toBytes)]
    pub fn to_bytes(&self) -> Result<Vec<u8>, JsError> {
        self.db.to_bytes().map_err(js_err)
    }

    /// Insert or replace a record. `metadata` is an optional plain object.
    pub fn upsert(&mut self, id: &str, vector: &[f32], metadata: JsValue) -> Result<(), JsError> {
        let meta = metadata_from_js(metadata)?;
        self.db.upsert(id, vector, meta).map_err(js_err)
    }

    /// Insert a new record; throws if the id already exists.
    pub fn insert(&mut self, id: &str, vector: &[f32], metadata: JsValue) -> Result<(), JsError> {
        let meta = metadata_from_js(metadata)?;
        self.db.insert(id, vector, meta).map_err(js_err)
    }

    /// Insert many records at once. `vectors` is a flat `Float32Array` of
    /// `ids.length * dim` numbers; `metadata` is an optional array of objects.
    #[wasm_bindgen(js_name = upsertBatch)]
    pub fn upsert_batch(
        &mut self,
        ids: Vec<String>,
        vectors: &[f32],
        metadata: JsValue,
    ) -> Result<(), JsError> {
        let dim = self.db.config().dim;
        if vectors.len() != ids.len() * dim {
            return Err(js_err(format!(
                "expected {} numbers for {} vectors of dim {dim}, got {}",
                ids.len() * dim,
                ids.len(),
                vectors.len()
            )));
        }
        let metas: Vec<Option<Value>> = if metadata.is_undefined() || metadata.is_null() {
            vec![None; ids.len()]
        } else {
            let list: Vec<Option<Value>> =
                serde_wasm_bindgen::from_value(metadata).map_err(js_err)?;
            if list.len() != ids.len() {
                return Err(js_err("metadata array length must match ids length"));
            }
            list
        };
        for ((id, v), m) in ids.iter().zip(vectors.chunks_exact(dim)).zip(metas) {
            self.db.upsert(id, v, m).map_err(js_err)?;
        }
        Ok(())
    }

    /// Delete a record; returns `false` if it did not exist.
    pub fn delete(&mut self, id: &str) -> Result<bool, JsError> {
        self.db.delete(id).map_err(js_err)
    }

    /// `{ id, vector, metadata }` or `undefined`.
    pub fn get(&self, id: &str) -> Result<JsValue, JsError> {
        match self.db.get(id) {
            Some(r) => to_js(&r),
            None => Ok(JsValue::UNDEFINED),
        }
    }

    /// `true` if the id exists.
    pub fn contains(&self, id: &str) -> bool {
        self.db.contains(id)
    }

    /// Nearest neighbours: an array of `{ id, distance, metadata }`.
    /// `options`: `{ filter, ef, exact, includeMetadata }` (all optional).
    pub fn search(&self, query: &[f32], k: usize, options: JsValue) -> Result<JsValue, JsError> {
        let o: JsSearchOptions = if options.is_undefined() || options.is_null() {
            JsSearchOptions::default()
        } else {
            strict_from_js(options, "search options")?
        };
        let mut opts = SearchOptions::new(k);
        if let Some(f) = &o.filter {
            opts = opts.filter(Filter::parse(f).map_err(js_err)?);
        }
        if let Some(ef) = o.ef {
            opts = opts.ef(ef);
        }
        opts = opts
            .exact(o.exact.unwrap_or(false))
            .include_metadata(o.include_metadata.unwrap_or(true));
        let hits = self.db.search(query, &opts).map_err(js_err)?;
        to_js(&hits)
    }

    /// Train product quantization now (normally automatic).
    #[wasm_bindgen(js_name = trainPq)]
    pub fn train_pq(&mut self) -> Result<(), JsError> {
        self.db.train_pq().map_err(js_err)
    }

    /// Remove deleted records and rebuild the index.
    pub fn compact(&mut self) -> Result<(), JsError> {
        self.db.compact().map_err(js_err)
    }

    /// Size and state information.
    pub fn stats(&self) -> Result<JsValue, JsError> {
        to_js(&self.db.stats())
    }

    /// The active configuration.
    pub fn config(&self) -> Result<JsValue, JsError> {
        to_js(self.db.config())
    }

    /// Ids of all live records.
    pub fn ids(&self) -> Vec<String> {
        self.db.ids()
    }

    /// Number of live records.
    #[wasm_bindgen(getter)]
    pub fn size(&self) -> usize {
        self.db.len()
    }

    /// Vector dimension.
    #[wasm_bindgen(getter)]
    pub fn dim(&self) -> usize {
        self.db.config().dim
    }
}

/// Embed text with Quanta's built-in feature-hashing embedder (lexical
/// similarity, no model download). Returns a unit-length `Float32Array`.
#[wasm_bindgen(js_name = embedText)]
pub fn embed_text(text: &str, dim: usize) -> Result<Vec<f32>, JsError> {
    if dim == 0 {
        return Err(js_err("dim must be positive"));
    }
    Ok(HashEmbedder::new(dim).embed(text))
}

/// Name of the SIMD kernel compiled into this build (`wasm-simd128` or `scalar`).
#[wasm_bindgen(js_name = simdKernel)]
pub fn simd_kernel() -> String {
    quanta::distance::simd_kernel().to_string()
}

/// Library version.
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
