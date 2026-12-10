//! Hierarchical Navigable Small World graph (Malkov & Yashunin, 2016).
//!
//! The graph only stores node ids and links. Distances come from closures the
//! caller supplies, so the same graph can be searched with exact distances
//! (full vectors) or with PQ approximations (compressed codes).
//!
//! Layer 0 links are stored in one flat array (`m0 + 1` slots per node, the
//! first slot is the neighbour count): cache-friendly and only one allocation.
//! Upper layers hold few nodes and use small vectors.

use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::rng::Rng;

/// Hard cap on the number of layers (levels are drawn from an exponential distribution).
const MAX_LEVEL: usize = 16;

/// `f32` with a total order so it can live in a heap.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Dist(f32);
impl Eq for Dist {}
impl PartialOrd for Dist {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Dist {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

/// Reusable "visited" marks. Clearing is O(1) by bumping an epoch.
#[derive(Default)]
struct Visited {
    marks: Vec<u32>,
    epoch: u32,
}

impl Visited {
    fn prepare(&mut self, n: usize) {
        if self.marks.len() < n {
            self.marks.resize(n, 0);
        }
        self.epoch = self.epoch.wrapping_add(1);
        if self.epoch == 0 {
            self.marks.iter_mut().for_each(|m| *m = 0);
            self.epoch = 1;
        }
    }

    /// Mark `i`; returns `true` if it was already marked.
    #[inline]
    fn check_and_mark(&mut self, i: u32) -> bool {
        let slot = &mut self.marks[i as usize];
        if *slot == self.epoch {
            true
        } else {
            *slot = self.epoch;
            false
        }
    }
}

/// Pool of `Visited` buffers so concurrent searches do not allocate O(n) each time.
#[derive(Default)]
struct VisitedPool(Mutex<Vec<Visited>>);

impl VisitedPool {
    fn take(&self) -> Visited {
        self.0
            .lock()
            .map(|mut p| p.pop())
            .ok()
            .flatten()
            .unwrap_or_default()
    }
    fn give(&self, v: Visited) {
        if let Ok(mut p) = self.0.lock()
            && p.len() < 64
        {
            p.push(v);
        }
    }
}

impl Clone for VisitedPool {
    fn clone(&self) -> Self {
        Self::default()
    }
}

/// The HNSW graph.
#[derive(Clone, Serialize, Deserialize)]
pub struct Hnsw {
    m: usize,
    m0: usize,
    ef_construction: usize,
    level_mult: f64,
    levels: Vec<u8>,
    /// `len * (m0 + 1)` slots: `[count, n_1, .., n_m0]` per node.
    layer0: Vec<u32>,
    /// `upper[node][layer - 1]` = neighbours on that layer.
    upper: Vec<Vec<Vec<u32>>>,
    entry_point: Option<u32>,
    max_level: usize,
    rng: Rng,
    #[serde(skip)]
    pool: VisitedPool,
}

impl std::fmt::Debug for Hnsw {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hnsw")
            .field("nodes", &self.len())
            .field("m", &self.m)
            .field("ef_construction", &self.ef_construction)
            .field("max_level", &self.max_level)
            .finish()
    }
}

impl Hnsw {
    /// New empty graph. `m` = links per node on upper layers (layer 0 gets `2m`).
    pub fn new(m: usize, ef_construction: usize, seed: u64) -> Self {
        let m = m.max(2);
        Self {
            m,
            m0: m * 2,
            ef_construction: ef_construction.max(m),
            level_mult: 1.0 / (m as f64).ln(),
            levels: Vec::new(),
            layer0: Vec::new(),
            upper: Vec::new(),
            entry_point: None,
            max_level: 0,
            rng: Rng::new(seed),
            pool: VisitedPool::default(),
        }
    }

    /// Number of nodes in the graph (including logically deleted ones).
    pub fn len(&self) -> usize {
        self.levels.len()
    }

    /// `true` when the graph has no nodes.
    pub fn is_empty(&self) -> bool {
        self.levels.is_empty()
    }

    /// Approximate heap memory used by the graph.
    pub fn memory_bytes(&self) -> usize {
        let upper: usize = self
            .upper
            .iter()
            .map(|l| l.iter().map(|v| v.capacity() * 4 + 24).sum::<usize>() + 24)
            .sum();
        self.levels.len() + self.layer0.len() * 4 + upper
    }

    /// Neighbours of `node` on `layer`.
    #[inline]
    pub fn neighbors(&self, node: u32, layer: usize) -> &[u32] {
        if layer == 0 {
            let base = node as usize * (self.m0 + 1);
            let count = self.layer0[base] as usize;
            &self.layer0[base + 1..base + 1 + count]
        } else {
            &self.upper[node as usize][layer - 1]
        }
    }

    fn set_neighbors(&mut self, node: u32, layer: usize, links: &[u32]) {
        if layer == 0 {
            let base = node as usize * (self.m0 + 1);
            let n = links.len().min(self.m0);
            self.layer0[base] = n as u32;
            self.layer0[base + 1..base + 1 + n].copy_from_slice(&links[..n]);
        } else {
            let slot = &mut self.upper[node as usize][layer - 1];
            slot.clear();
            slot.extend_from_slice(links);
        }
    }

    fn random_level(&mut self) -> usize {
        let u = self.rng.next_f64().max(f64::MIN_POSITIVE);
        ((-u.ln() * self.level_mult) as usize).min(MAX_LEVEL)
    }

    /// Insert the next node (its id must equal `self.len()`).
    ///
    /// * `dist_to_new(x)` — distance from the new node to existing node `x`.
    /// * `dist_pair(a, b)` — distance between two existing nodes (the new node included).
    pub fn insert<D, P>(&mut self, node: u32, dist_to_new: D, dist_pair: P)
    where
        D: Fn(u32) -> f32,
        P: Fn(u32, u32) -> f32,
    {
        assert_eq!(
            node as usize,
            self.len(),
            "HNSW nodes must be inserted in order"
        );
        let level = self.random_level();
        self.levels.push(level as u8);
        self.layer0.extend(std::iter::repeat_n(0, self.m0 + 1));
        self.upper.push(vec![Vec::new(); level]);

        let Some(entry) = self.entry_point else {
            self.entry_point = Some(node);
            self.max_level = level;
            return;
        };

        let mut visited = self.pool.take();
        let mut eps = vec![(dist_to_new(entry), entry)];

        // Greedy descent through layers above the new node's level.
        for layer in (level + 1..=self.max_level).rev() {
            eps = self.search_layer(&eps, &dist_to_new, 1, layer, None, &mut visited);
        }

        for layer in (0..=level.min(self.max_level)).rev() {
            let candidates = self.search_layer(
                &eps,
                &dist_to_new,
                self.ef_construction,
                layer,
                None,
                &mut visited,
            );
            let max_links = if layer == 0 { self.m0 } else { self.m };
            let selected = select_neighbors(&candidates, self.m, &dist_pair);
            self.set_neighbors(node, layer, &selected);

            for &nb in &selected {
                let mut links = self.neighbors(nb, layer).to_vec();
                if links.contains(&node) {
                    continue;
                }
                if links.len() < max_links {
                    links.push(node);
                } else {
                    // Over capacity: re-select the best `max_links` with the heuristic.
                    let mut cands: Vec<(f32, u32)> = links
                        .iter()
                        .map(|&x| (dist_pair(nb, x), x))
                        .chain(std::iter::once((dist_pair(nb, node), node)))
                        .collect();
                    cands.sort_by(|a, b| a.0.total_cmp(&b.0));
                    links = select_neighbors(&cands, max_links, &dist_pair);
                }
                self.set_neighbors(nb, layer, &links);
            }
            eps = candidates;
        }
        self.pool.give(visited);

        if level > self.max_level {
            self.max_level = level;
            self.entry_point = Some(node);
        }
    }

    /// k-NN search. Returns up to `ef` `(distance, node)` pairs sorted by distance.
    ///
    /// Nodes rejected by `accept` are still traversed (so the graph stays
    /// connected) but never returned.
    pub fn search<D>(
        &self,
        dist: D,
        ef: usize,
        accept: Option<&dyn Fn(u32) -> bool>,
    ) -> Vec<(f32, u32)>
    where
        D: Fn(u32) -> f32,
    {
        let Some(entry) = self.entry_point else {
            return Vec::new();
        };
        let mut visited = self.pool.take();
        let mut eps = vec![(dist(entry), entry)];
        for layer in (1..=self.max_level).rev() {
            eps = self.search_layer(&eps, &dist, 1, layer, None, &mut visited);
        }
        let result = self.search_layer(&eps, &dist, ef.max(1), 0, accept, &mut visited);
        self.pool.give(visited);
        result
    }

    /// Best-first search on one layer. Returns accepted nodes sorted ascending.
    fn search_layer<D>(
        &self,
        entry_points: &[(f32, u32)],
        dist: &D,
        ef: usize,
        layer: usize,
        accept: Option<&dyn Fn(u32) -> bool>,
        visited: &mut Visited,
    ) -> Vec<(f32, u32)>
    where
        D: Fn(u32) -> f32,
    {
        visited.prepare(self.len());
        let ok = |x: u32| accept.is_none_or(|f| f(x));
        let mut candidates: BinaryHeap<Reverse<(Dist, u32)>> = BinaryHeap::new();
        let mut results: BinaryHeap<(Dist, u32)> = BinaryHeap::new();

        for &(d, ep) in entry_points {
            if visited.check_and_mark(ep) {
                continue;
            }
            candidates.push(Reverse((Dist(d), ep)));
            if ok(ep) {
                results.push((Dist(d), ep));
                if results.len() > ef {
                    results.pop();
                }
            }
        }

        while let Some(Reverse((Dist(d), node))) = candidates.pop() {
            if results.len() >= ef && results.peek().is_some_and(|w| d > w.0.0) {
                break;
            }
            for &nb in self.neighbors(node, layer) {
                if visited.check_and_mark(nb) {
                    continue;
                }
                let dn = dist(nb);
                let worst = results.peek().map_or(f32::INFINITY, |w| w.0.0);
                if results.len() < ef || dn < worst {
                    candidates.push(Reverse((Dist(dn), nb)));
                    if ok(nb) {
                        results.push((Dist(dn), nb));
                        if results.len() > ef {
                            results.pop();
                        }
                    }
                }
            }
        }

        let mut out: Vec<(f32, u32)> = results.into_iter().map(|(d, n)| (d.0, n)).collect();
        out.sort_by(|a, b| a.0.total_cmp(&b.0));
        out
    }
}

/// Neighbour-selection heuristic (paper's Algorithm 4 with `keepPrunedConnections`).
/// A candidate is kept only if it is closer to the base node than to every
/// already-selected neighbour, which spreads links in different directions.
/// Remaining slots are then filled with the closest pruned candidates.
fn select_neighbors<P: Fn(u32, u32) -> f32>(
    sorted: &[(f32, u32)],
    m: usize,
    dist_pair: &P,
) -> Vec<u32> {
    let mut selected: Vec<u32> = Vec::with_capacity(m);
    let mut pruned: Vec<u32> = Vec::new();
    for &(d, c) in sorted {
        if selected.len() >= m {
            break;
        }
        if selected.iter().all(|&s| dist_pair(c, s) > d) {
            selected.push(c);
        } else {
            pruned.push(c);
        }
    }
    for p in pruned {
        if selected.len() >= m {
            break;
        }
        selected.push(p);
    }
    selected
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::distance::l2_squared;

    fn random_data(n: usize, dim: usize, seed: u64) -> Vec<Vec<f32>> {
        let mut rng = Rng::new(seed);
        (0..n)
            .map(|_| (0..dim).map(|_| rng.gaussian()).collect())
            .collect()
    }

    fn build(data: &[Vec<f32>]) -> Hnsw {
        let mut h = Hnsw::new(16, 100, 42);
        for i in 0..data.len() {
            let new = &data[i];
            h.insert(
                i as u32,
                |x| l2_squared(new, &data[x as usize]),
                |a, b| l2_squared(&data[a as usize], &data[b as usize]),
            );
        }
        h
    }

    fn exact(data: &[Vec<f32>], q: &[f32], k: usize) -> Vec<u32> {
        let mut all: Vec<(f32, u32)> = data
            .iter()
            .enumerate()
            .map(|(i, v)| (l2_squared(q, v), i as u32))
            .collect();
        all.sort_by(|a, b| a.0.total_cmp(&b.0));
        all.into_iter().take(k).map(|x| x.1).collect()
    }

    #[test]
    fn empty_graph() {
        let h = Hnsw::new(8, 50, 1);
        assert!(h.search(|_| 0.0, 10, None).is_empty());
    }

    #[test]
    fn high_recall_on_random_data() {
        let data = random_data(3000, 24, 1);
        let h = build(&data);
        let queries = random_data(100, 24, 2);
        let k = 10;
        let mut hits = 0;
        for q in &queries {
            let res = h.search(|x| l2_squared(q, &data[x as usize]), 64, None);
            let truth = exact(&data, q, k);
            hits += res
                .iter()
                .take(k)
                .filter(|(_, n)| truth.contains(n))
                .count();
        }
        let recall = hits as f64 / (queries.len() * k) as f64;
        assert!(recall > 0.95, "recall {recall}");
    }

    #[test]
    fn results_sorted_and_unique() {
        let data = random_data(500, 8, 3);
        let h = build(&data);
        let q = &data[7];
        let res = h.search(|x| l2_squared(q, &data[x as usize]), 50, None);
        assert_eq!(res[0].1, 7);
        for w in res.windows(2) {
            assert!(w[0].0 <= w[1].0);
        }
        let mut ids: Vec<u32> = res.iter().map(|r| r.1).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), res.len());
    }

    #[test]
    fn filter_only_returns_accepted() {
        let data = random_data(1000, 8, 4);
        let h = build(&data);
        let q = &data[0];
        let accept = |x: u32| x.is_multiple_of(3);
        let res = h.search(|x| l2_squared(q, &data[x as usize]), 30, Some(&accept));
        assert_eq!(res.len(), 30);
        assert!(res.iter().all(|(_, n)| n % 3 == 0));
    }

    #[test]
    fn degree_bounded() {
        let data = random_data(2000, 8, 5);
        let h = build(&data);
        for n in 0..h.len() as u32 {
            assert!(h.neighbors(n, 0).len() <= h.m0);
            assert!(!h.neighbors(n, 0).contains(&n));
        }
    }
}
