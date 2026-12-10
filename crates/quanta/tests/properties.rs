//! Property-based tests: random operation sequences must behave like a simple model.

use std::collections::BTreeMap;

use proptest::prelude::*;
use quanta::{Config, Database, Metric, SearchOptions};
use serde_json::json;

#[derive(Debug, Clone)]
enum Op {
    Upsert(u8, [i8; 4]),
    Delete(u8),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (0u8..40, prop::array::uniform4(-5i8..5)).prop_map(|(id, v)| Op::Upsert(id, v)),
        1 => (0u8..40).prop_map(Op::Delete),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn behaves_like_a_map(ops in prop::collection::vec(op(), 1..120)) {
        let mut cfg = Config::new(4, Metric::L2);
        cfg.pq.train_after = 16; // exercise PQ on tiny data too
        cfg.search.exact_threshold = 1;
        let mut db = Database::in_memory(cfg).unwrap();
        let mut model: BTreeMap<String, Vec<f32>> = BTreeMap::new();
        for o in &ops {
            match o {
                Op::Upsert(id, v) => {
                    let v: Vec<f32> = v.iter().map(|&x| x as f32).collect();
                    db.upsert(&id.to_string(), &v, Some(json!({"id": id}))).unwrap();
                    model.insert(id.to_string(), v);
                }
                Op::Delete(id) => {
                    let existed = db.delete(&id.to_string()).unwrap();
                    prop_assert_eq!(existed, model.remove(&id.to_string()).is_some());
                }
            }
        }
        prop_assert_eq!(db.len(), model.len());
        for (id, v) in &model {
            prop_assert_eq!(&db.get(id).unwrap().vector, v);
        }
        // Exact search agrees with a brute-force model.
        let q = [0.5f32, -0.5, 1.0, 0.0];
        let hits = db.search(&q, &SearchOptions::new(model.len() + 5).exact(true)).unwrap();
        prop_assert_eq!(hits.len(), model.len());
        let mut expected: Vec<f32> = model.values()
            .map(|v| v.iter().zip(&q).map(|(a, b)| (a - b) * (a - b)).sum::<f32>().sqrt())
            .collect();
        expected.sort_by(f32::total_cmp);
        for (h, e) in hits.iter().zip(&expected) {
            prop_assert!((h.distance - e).abs() < 1e-4);
        }
        // Graph search only returns live ids, without duplicates.
        let approx = db.search(&q, &SearchOptions::new(10)).unwrap();
        let mut seen = std::collections::HashSet::new();
        for h in &approx {
            prop_assert!(model.contains_key(&h.id));
            prop_assert!(seen.insert(h.id.clone()));
        }
        // Serialization round-trips.
        let back = Database::from_bytes(&db.to_bytes().unwrap()).unwrap();
        prop_assert_eq!(back.len(), db.len());
    }
}
