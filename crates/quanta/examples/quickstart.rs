//! Quick tour of the Rust API.
//!
//! ```text
//! cargo run --release --example quickstart -- [path/to/file.qdb]
//! ```
//!
//! Creates (or reopens) a file-backed database of short documents, embedded
//! with the built-in `HashEmbedder`, and runs a few searches with filters.

use quanta::{Config, Database, Filter, HashEmbedder, Metric, SearchOptions};
use serde_json::json;

const DOCS: &[(&str, &str, &str, i64)] = &[
    (
        "rust-1",
        "Rust guarantees memory safety without a garbage collector",
        "programming",
        2015,
    ),
    (
        "rust-2",
        "Ownership and borrowing make concurrent Rust code safe",
        "programming",
        2018,
    ),
    (
        "py-1",
        "Python is popular for data science and machine learning",
        "programming",
        2019,
    ),
    (
        "db-1",
        "Vector databases index embeddings for similarity search",
        "databases",
        2023,
    ),
    (
        "db-2",
        "HNSW graphs give fast approximate nearest neighbour search",
        "databases",
        2016,
    ),
    (
        "db-3",
        "Product quantization compresses vectors into a few bytes",
        "databases",
        2011,
    ),
    (
        "edge-1",
        "Raspberry Pi boards run small machine learning models at the edge",
        "hardware",
        2021,
    ),
    (
        "edge-2",
        "WebAssembly lets native code run inside the web browser",
        "web",
        2017,
    ),
    (
        "food-1",
        "A slow cooked tomato sauce needs garlic, basil and olive oil",
        "cooking",
        2020,
    ),
    (
        "food-2",
        "Sourdough bread rises slowly thanks to wild yeast",
        "cooking",
        2022,
    ),
];

fn main() -> quanta::Result<()> {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "quickstart.qdb".to_string());
    let dim = 256;
    let embedder = HashEmbedder::new(dim);

    let mut config = Config::new(dim, Metric::Cosine);
    config.pq.train_after = 8; // tiny demo: train compression almost immediately
    let mut db = Database::open(&path, Some(config))?;

    for (id, text, category, year) in DOCS {
        db.upsert(
            id,
            &embedder.embed(text),
            Some(json!({"text": text, "category": category, "year": year})),
        )?;
    }
    println!(
        "{} documents in {path} (SIMD: {})\n",
        db.len(),
        quanta::distance::simd_kernel()
    );

    let show = |title: &str, hits: Vec<quanta::SearchResult>| {
        println!("{title}");
        for h in hits {
            let m = h.metadata.unwrap_or_default();
            println!(
                "  {:<7} similarity {:.3}  [{} {}]  {}",
                h.id,
                1.0 - h.distance,
                m["category"],
                m["year"],
                m["text"]
            );
        }
        println!();
    };

    let q = embedder.embed("fast similarity search over vectors");
    show(
        "Query: \"fast similarity search over vectors\"",
        db.search(&q, &SearchOptions::new(3))?,
    );

    let filter = Filter::parse(&json!({"category": "programming", "year": {"$gte": 2016}}))?;
    let q = embedder.embed("safe systems programming");
    show(
        "Query: \"safe systems programming\" where category = programming and year >= 2016",
        db.search(&q, &SearchOptions::new(3).filter(filter))?,
    );

    let stats = db.stats();
    println!(
        "pq trained: {}, {} bytes/vector ({}x smaller), graph {} KiB",
        stats.pq_trained,
        stats.pq_code_bytes,
        stats.compression_ratio,
        stats.graph_bytes / 1024
    );
    db.close()?;
    println!("saved {path}");
    Ok(())
}
