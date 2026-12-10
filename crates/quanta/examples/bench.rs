//! Recall / latency / memory benchmark.
//!
//! ```text
//! cargo run --release --example bench -- [options]
//!
//!   --n <N>             vectors to index                  (default 20000)
//!   --dim <D>           dimension for synthetic data      (default 128)
//!   --queries <Q>       number of queries                 (default 200)
//!   --k <K>             neighbours per query              (default 10)
//!   --metric <M>        cosine | dot | l2                 (default l2)
//!   --ef <list>         comma-separated ef values         (default 16,32,64,128,256)
//!   --base <file>       .fvecs file to index (e.g. SIFT sift_base.fvecs)
//!   --query <file>      .fvecs file with queries          (e.g. sift_query.fvecs)
//!   --pq-subspaces <M>  PQ bytes per vector (must divide dim; default dim/4)
//!   --json <file>       also write results as JSON
//! ```
//!
//! Without `--base`, it generates clustered Gaussian data (a reasonable proxy
//! for real embeddings, which are clustered too). Ground truth is computed by
//! exhaustive search, so recall numbers are exact.

use std::time::Instant;

use quanta::rng::Rng;
use quanta::{Config, Database, Metric, SearchOptions};

struct Args {
    n: usize,
    dim: usize,
    queries: usize,
    k: usize,
    metric: Metric,
    efs: Vec<usize>,
    base: Option<String>,
    query: Option<String>,
    json: Option<String>,
    pq_subspaces: Option<usize>,
}

fn parse_args() -> Args {
    let mut a = Args {
        n: 20_000,
        dim: 128,
        queries: 200,
        k: 10,
        metric: Metric::L2,
        efs: vec![16, 32, 64, 128, 256],
        base: None,
        query: None,
        json: None,
        pq_subspaces: None,
    };
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < argv.len() {
        let val = || {
            argv.get(i + 1)
                .cloned()
                .unwrap_or_else(|| panic!("missing value for {}", argv[i]))
        };
        match argv[i].as_str() {
            "--n" => a.n = val().parse().expect("--n"),
            "--dim" => a.dim = val().parse().expect("--dim"),
            "--queries" => a.queries = val().parse().expect("--queries"),
            "--k" => a.k = val().parse().expect("--k"),
            "--metric" => a.metric = Metric::parse(&val()).expect("--metric"),
            "--ef" => {
                a.efs = val()
                    .split(',')
                    .map(|x| x.trim().parse().expect("--ef"))
                    .collect()
            }
            "--base" => a.base = Some(val()),
            "--query" => a.query = Some(val()),
            "--json" => a.json = Some(val()),
            "--pq-subspaces" => a.pq_subspaces = Some(val().parse().expect("--pq-subspaces")),
            "--help" | "-h" => {
                println!("see the doc comment at the top of examples/bench.rs");
                std::process::exit(0);
            }
            other => panic!("unknown argument {other}"),
        }
        i += 2;
    }
    a
}

/// Read a `.fvecs` file (each row: little-endian i32 dim, then dim f32s).
fn read_fvecs(path: &str, limit: usize) -> (usize, Vec<Vec<f32>>) {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("reading {path}: {e}"));
    let mut out = Vec::new();
    let mut pos = 0;
    let mut dim = 0;
    while pos + 4 <= bytes.len() && out.len() < limit {
        let d = i32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap()) as usize;
        dim = d;
        pos += 4;
        let row: Vec<f32> = bytes[pos..pos + d * 4]
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
            .collect();
        pos += d * 4;
        out.push(row);
    }
    (dim, out)
}

fn synthetic(n: usize, dim: usize, seed: u64) -> Vec<Vec<f32>> {
    // Clustered data: 100 centres (fixed, shared by base and query sets), points
    // spread around them with varying spread. `seed` only changes the points.
    let clusters = 100;
    let mut centre_rng = Rng::new(99);
    let centers: Vec<Vec<f32>> = (0..clusters)
        .map(|_| (0..dim).map(|_| centre_rng.gaussian()).collect())
        .collect();
    let spreads: Vec<f32> = (0..clusters)
        .map(|_| 0.2 + centre_rng.next_f64() as f32 * 0.4)
        .collect();
    let mut rng = Rng::new(seed);
    (0..n)
        .map(|_| {
            let c = rng.below(clusters);
            centers[c]
                .iter()
                .map(|x| x + rng.gaussian() * spreads[c])
                .collect()
        })
        .collect()
}

fn mib(b: usize) -> f64 {
    b as f64 / (1024.0 * 1024.0)
}

fn main() {
    let args = parse_args();
    let (dim, base, queries) = match &args.base {
        Some(path) => {
            let (dim, base) = read_fvecs(path, args.n);
            let queries = match &args.query {
                Some(q) => read_fvecs(q, args.queries).1,
                None => base
                    .iter()
                    .step_by((base.len() / args.queries).max(1))
                    .take(args.queries)
                    .cloned()
                    .collect(),
            };
            (dim, base, queries)
        }
        None => {
            let base = synthetic(args.n, args.dim, 1);
            // Queries come from the same distribution but are not in the index.
            let queries = synthetic(args.queries, args.dim, 2);
            (args.dim, base, queries)
        }
    };
    let n = base.len();
    let k = args.k;
    println!(
        "Quanta benchmark: {n} vectors x {dim} dims, {} queries, k={k}, metric={}",
        queries.len(),
        args.metric.name()
    );
    println!("SIMD kernel: {}\n", quanta::distance::simd_kernel());

    let mut rows = Vec::new();
    for pq in [false, true] {
        let mut cfg = Config::new(dim, args.metric);
        cfg.pq.enabled = pq;
        cfg.pq.subspaces = args.pq_subspaces;
        cfg.pq.train_after = n.clamp(2, 5_000);
        cfg.search.exact_threshold = 0;
        let mut db = Database::in_memory(cfg).expect("config");
        let t = Instant::now();
        for (i, v) in base.iter().enumerate() {
            db.upsert(&i.to_string(), v, None).expect("upsert");
        }
        let build = t.elapsed().as_secs_f64();

        // Ground truth (computed once per index; identical for both).
        let truth: Vec<Vec<String>> = queries
            .iter()
            .map(|q| {
                db.search(
                    q,
                    &SearchOptions::new(k).exact(true).include_metadata(false),
                )
                .expect("search")
                .into_iter()
                .map(|r| r.id)
                .collect()
            })
            .collect();

        let st = db.stats();
        let label = if pq {
            format!("HNSW+PQ ({} B/vector)", st.pq_code_bytes)
        } else {
            "HNSW (f32)".to_string()
        };
        let search_ram = st.graph_bytes
            + if pq {
                st.code_bytes
            } else {
                st.vector_ram_bytes
            };
        println!(
            "== {label} ==  build {build:.2}s ({:.0} inserts/s), search-path RAM {:.1} MiB",
            n as f64 / build,
            mib(search_ram)
        );
        println!(
            "   {:>5}  {:>9}  {:>10}  {:>10}",
            "ef", "recall@k", "QPS", "p50 (ms)"
        );
        for &ef in &args.efs {
            let opts = SearchOptions::new(k).ef(ef).include_metadata(false);
            let mut hits = 0;
            let mut lat = Vec::with_capacity(queries.len());
            let t = Instant::now();
            for (q, tr) in queries.iter().zip(&truth) {
                let t1 = Instant::now();
                let res = db.search(q, &opts).expect("search");
                lat.push(t1.elapsed().as_secs_f64() * 1e3);
                hits += res.iter().filter(|r| tr.contains(&r.id)).count();
            }
            let total = t.elapsed().as_secs_f64();
            lat.sort_by(f64::total_cmp);
            let recall = hits as f64 / (queries.len() * k) as f64;
            let qps = queries.len() as f64 / total;
            let p50 = lat[lat.len() / 2];
            println!("   {ef:>5}  {recall:>9.3}  {qps:>10.0}  {p50:>10.3}");
            rows.push(format!(
                r#"{{"index":"{}","ef":{ef},"recall":{recall:.4},"qps":{qps:.1},"p50_ms":{p50:.4},"build_s":{build:.3},"search_ram_bytes":{search_ram},"code_bytes_per_vector":{}}}"#,
                if pq { "hnsw+pq" } else { "hnsw" },
                st.pq_code_bytes
            ));
        }
        println!();
    }

    if let Some(path) = &args.json {
        let json = format!(
            r#"{{"n":{n},"dim":{dim},"queries":{},"k":{k},"metric":"{}","simd":"{}","results":[{}]}}"#,
            queries.len(),
            args.metric.name(),
            quanta::distance::simd_kernel(),
            rows.join(",")
        );
        std::fs::write(path, json).expect("write json");
        println!("wrote {path}");
    }
}
