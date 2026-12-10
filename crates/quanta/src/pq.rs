//! Product quantization (PQ).
//!
//! A `dim`-dimensional vector is split into `m` sub-vectors of `dsub = dim / m`
//! dimensions. For every sub-space, k-means learns `ksub ≤ 256` centroids, so a
//! sub-vector can be replaced by the one-byte index of its nearest centroid.
//! A 384-dim `f32` vector (1536 bytes) becomes 192 bytes with the default
//! `m = 192` (8x smaller), or 96 bytes with `m = 96` (16x).
//!
//! At query time we pre-compute, for each sub-space, the distance from the
//! query's sub-vector to all `ksub` centroids (the *distance table*). The
//! approximate distance to any encoded vector is then the sum of `m` table
//! look-ups — asymmetric distance computation (ADC).

use serde::{Deserialize, Serialize};

use crate::distance::{Metric, dot, l2_squared};
use crate::error::{Error, Result};
use crate::rng::Rng;

/// Parameters for [`ProductQuantizer::train`].
#[derive(Clone, Debug)]
pub struct PqTrainParams {
    /// Number of sub-spaces `m`; must divide the dimension.
    pub subspaces: usize,
    /// Centroids per sub-space, 2..=256.
    pub centroids: usize,
    /// Maximum Lloyd iterations.
    pub iterations: usize,
    /// Seed for k-means++ initialisation.
    pub seed: u64,
}

/// A trained product quantizer.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProductQuantizer {
    dim: usize,
    m: usize,
    ksub: usize,
    dsub: usize,
    metric: Metric,
    /// `m * ksub * dsub` floats: centroid `c` of sub-space `j` starts at `(j * ksub + c) * dsub`.
    centroids: Vec<f32>,
}

/// Choose a sensible number of sub-spaces for `dim`: prefers 2 dimensions per
/// sub-space (8x compression, near-lossless ranking after re-ranking), then 4, 8, ...
/// Use fewer sub-spaces (`pq.subspaces`) for 16x / 32x compression at lower recall.
pub fn auto_subspaces(dim: usize) -> usize {
    for dsub in [2, 4, 8, 3, 16, 6, 12, 32, 1] {
        if dim.is_multiple_of(dsub) {
            return dim / dsub;
        }
    }
    dim
}

impl ProductQuantizer {
    /// Train on `n = data.len() / dim` row-major vectors.
    ///
    /// If there are fewer training vectors than requested centroids, the number
    /// of centroids is reduced to the number of vectors.
    pub fn train(data: &[f32], dim: usize, metric: Metric, params: &PqTrainParams) -> Result<Self> {
        if dim == 0 || !data.len().is_multiple_of(dim) {
            return Err(Error::InvalidConfig(
                "training data does not match dimension".into(),
            ));
        }
        let n = data.len() / dim;
        let m = params.subspaces;
        if m == 0 || !dim.is_multiple_of(m) {
            return Err(Error::InvalidConfig(format!(
                "pq subspaces ({m}) must be a positive divisor of the dimension ({dim})"
            )));
        }
        if !(2..=256).contains(&params.centroids) {
            return Err(Error::InvalidConfig(format!(
                "pq centroids must be between 2 and 256, got {}",
                params.centroids
            )));
        }
        if n < 2 {
            return Err(Error::InvalidConfig(
                "need at least 2 vectors to train product quantization".into(),
            ));
        }
        let ksub = params.centroids.min(n);
        let dsub = dim / m;

        let train_subspace = |j: usize| -> Vec<f32> {
            // Gather the j-th sub-vector of every training vector into a contiguous buffer.
            let mut sub = Vec::with_capacity(n * dsub);
            for i in 0..n {
                let start = i * dim + j * dsub;
                sub.extend_from_slice(&data[start..start + dsub]);
            }
            let mut rng = Rng::new(params.seed ^ (j as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15));
            kmeans(&sub, dsub, ksub, params.iterations, &mut rng)
        };

        #[cfg(feature = "parallel")]
        let per_space: Vec<Vec<f32>> = {
            use rayon::prelude::*;
            (0..m).into_par_iter().map(train_subspace).collect()
        };
        #[cfg(not(feature = "parallel"))]
        let per_space: Vec<Vec<f32>> = (0..m).map(train_subspace).collect();

        let centroids = per_space.concat();
        Ok(Self {
            dim,
            m,
            ksub,
            dsub,
            metric,
            centroids,
        })
    }

    /// Vector dimension.
    pub fn dim(&self) -> usize {
        self.dim
    }

    /// Number of sub-spaces (= bytes per encoded vector).
    pub fn code_size(&self) -> usize {
        self.m
    }

    /// Number of centroids per sub-space.
    pub fn centroids_per_subspace(&self) -> usize {
        self.ksub
    }

    #[inline]
    fn centroid(&self, j: usize, c: usize) -> &[f32] {
        let start = (j * self.ksub + c) * self.dsub;
        &self.centroids[start..start + self.dsub]
    }

    /// Encode a vector into `m` bytes, appending to `out`.
    pub fn encode_into(&self, v: &[f32], out: &mut Vec<u8>) {
        debug_assert_eq!(v.len(), self.dim);
        for j in 0..self.m {
            let sub = &v[j * self.dsub..(j + 1) * self.dsub];
            let mut best = 0usize;
            let mut best_d = f32::INFINITY;
            for c in 0..self.ksub {
                let d = l2_squared(sub, self.centroid(j, c));
                if d < best_d {
                    best_d = d;
                    best = c;
                }
            }
            out.push(best as u8);
        }
    }

    /// Encode a vector into a new buffer of `m` bytes.
    pub fn encode(&self, v: &[f32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.m);
        self.encode_into(v, &mut out);
        out
    }

    /// Reconstruct the approximate vector represented by `codes`.
    pub fn decode(&self, codes: &[u8]) -> Vec<f32> {
        let mut out = Vec::with_capacity(self.dim);
        for (j, &c) in codes.iter().enumerate() {
            out.extend_from_slice(self.centroid(j, c as usize));
        }
        out
    }

    /// Pre-compute the per-sub-space distance table for a (prepared) query.
    pub fn distance_table(&self, query: &[f32]) -> DistanceTable {
        let mut table = Vec::with_capacity(self.m * self.ksub);
        for j in 0..self.m {
            let sub = &query[j * self.dsub..(j + 1) * self.dsub];
            for c in 0..self.ksub {
                let cen = self.centroid(j, c);
                table.push(match self.metric {
                    Metric::L2 => l2_squared(sub, cen),
                    Metric::Dot | Metric::Cosine => -dot(sub, cen),
                });
            }
        }
        DistanceTable {
            table,
            ksub: self.ksub,
            offset: if self.metric == Metric::Cosine {
                1.0
            } else {
                0.0
            },
        }
    }
}

/// Query-specific look-up table produced by [`ProductQuantizer::distance_table`].
pub struct DistanceTable {
    table: Vec<f32>,
    ksub: usize,
    offset: f32,
}

impl DistanceTable {
    /// Approximate internal distance between the query and an encoded vector.
    #[inline]
    pub fn distance(&self, codes: &[u8]) -> f32 {
        let mut sum = self.offset;
        let mut base = 0;
        for &c in codes {
            sum += self.table[base + c as usize];
            base += self.ksub;
        }
        sum
    }
}

/// k-means with k-means++ initialisation. Returns `k * d` centroid values.
/// `data` holds `n = data.len() / d` points and must contain at least `k` points.
pub(crate) fn kmeans(
    data: &[f32],
    d: usize,
    k: usize,
    iterations: usize,
    rng: &mut Rng,
) -> Vec<f32> {
    let n = data.len() / d;
    debug_assert!(n >= k && k > 0);
    let point = |i: usize| &data[i * d..(i + 1) * d];

    // --- k-means++ seeding ---
    let mut centroids = Vec::with_capacity(k * d);
    centroids.extend_from_slice(point(rng.below(n)));
    let mut min_d: Vec<f32> = (0..n)
        .map(|i| l2_squared(point(i), &centroids[..d]))
        .collect();
    for c in 1..k {
        let total: f64 = min_d.iter().map(|&x| x as f64).sum();
        let chosen = if total <= 0.0 {
            rng.below(n) // all remaining points coincide with a centroid
        } else {
            let mut target = rng.next_f64() * total;
            let mut idx = n - 1;
            for (i, &w) in min_d.iter().enumerate() {
                target -= w as f64;
                if target <= 0.0 {
                    idx = i;
                    break;
                }
            }
            idx
        };
        centroids.extend_from_slice(point(chosen));
        let new_c = &centroids[c * d..(c + 1) * d];
        for (i, md) in min_d.iter_mut().enumerate() {
            let dist = l2_squared(point(i), new_c);
            if dist < *md {
                *md = dist;
            }
        }
    }

    // --- Lloyd iterations ---
    let mut assign = vec![usize::MAX; n];
    let mut point_dist = vec![0f32; n];
    let mut sums = vec![0f64; k * d];
    let mut counts = vec![0usize; k];
    for _ in 0..iterations {
        let mut changed = 0usize;
        for i in 0..n {
            let p = point(i);
            let mut best = 0;
            let mut best_d = f32::INFINITY;
            for c in 0..k {
                let dist = l2_squared(p, &centroids[c * d..(c + 1) * d]);
                if dist < best_d {
                    best_d = dist;
                    best = c;
                }
            }
            if assign[i] != best {
                assign[i] = best;
                changed += 1;
            }
            point_dist[i] = best_d;
        }
        if changed == 0 {
            break;
        }
        sums.iter_mut().for_each(|s| *s = 0.0);
        counts.iter_mut().for_each(|c| *c = 0);
        for (i, &c) in assign.iter().enumerate() {
            counts[c] += 1;
            for (s, &x) in sums[c * d..(c + 1) * d].iter_mut().zip(point(i)) {
                *s += x as f64;
            }
        }
        for c in 0..k {
            if counts[c] == 0 {
                // Empty cluster: move it to the point that is currently worst served.
                let far = (0..n)
                    .max_by(|&a, &b| point_dist[a].total_cmp(&point_dist[b]))
                    .unwrap_or(0);
                centroids[c * d..(c + 1) * d].copy_from_slice(point(far));
                point_dist[far] = 0.0;
            } else {
                let inv = 1.0 / counts[c] as f64;
                for (dst, &s) in centroids[c * d..(c + 1) * d]
                    .iter_mut()
                    .zip(&sums[c * d..(c + 1) * d])
                {
                    *dst = (s * inv) as f32;
                }
            }
        }
    }
    centroids
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clustered(n: usize, dim: usize, clusters: usize, seed: u64) -> Vec<f32> {
        let mut rng = Rng::new(seed);
        let centers: Vec<f32> = (0..clusters * dim).map(|_| rng.gaussian() * 5.0).collect();
        let mut out = Vec::with_capacity(n * dim);
        for _ in 0..n {
            let c = rng.below(clusters);
            for x in 0..dim {
                out.push(centers[c * dim + x] + rng.gaussian() * 0.3);
            }
        }
        out
    }

    #[test]
    fn auto_subspaces_divides() {
        for dim in [1, 2, 3, 7, 16, 100, 128, 384, 768, 1536] {
            let m = auto_subspaces(dim);
            assert_eq!(dim % m, 0, "dim {dim}");
        }
        assert_eq!(auto_subspaces(384), 192);
        assert_eq!(auto_subspaces(100), 50);
        assert_eq!(auto_subspaces(99), 33);
        assert_eq!(auto_subspaces(7), 7);
    }

    #[test]
    fn kmeans_finds_obvious_clusters() {
        let mut data = Vec::new();
        for i in 0..100 {
            data.extend_from_slice(&[0.0 + (i % 3) as f32 * 0.01, 0.0]);
            data.extend_from_slice(&[10.0 + (i % 3) as f32 * 0.01, 10.0]);
        }
        let mut rng = Rng::new(1);
        let c = kmeans(&data, 2, 2, 25, &mut rng);
        let mut xs = [c[0], c[2]];
        xs.sort_by(f32::total_cmp);
        assert!(
            (xs[0] - 0.01).abs() < 0.05 && (xs[1] - 10.01).abs() < 0.05,
            "{c:?}"
        );
    }

    #[test]
    fn encode_decode_has_low_error() {
        let dim = 32;
        let data = clustered(2000, dim, 16, 9);
        let params = PqTrainParams {
            subspaces: 8,
            centroids: 64,
            iterations: 20,
            seed: 1,
        };
        let pq = ProductQuantizer::train(&data, dim, Metric::L2, &params).unwrap();
        assert_eq!(pq.code_size(), 8);
        let mut err = 0.0;
        let mut energy = 0.0;
        for i in 0..200 {
            let v = &data[i * dim..(i + 1) * dim];
            let r = pq.decode(&pq.encode(v));
            err += l2_squared(v, &r);
            energy += dot(v, v);
        }
        assert!(err / energy < 0.02, "relative error {}", err / energy);
    }

    #[test]
    fn adc_matches_decoded_distance() {
        let dim = 16;
        let data = clustered(500, dim, 8, 2);
        for metric in [Metric::L2, Metric::Dot, Metric::Cosine] {
            let params = PqTrainParams {
                subspaces: 4,
                centroids: 32,
                iterations: 10,
                seed: 3,
            };
            let pq = ProductQuantizer::train(&data, dim, metric, &params).unwrap();
            let q = &data[..dim];
            let table = pq.distance_table(q);
            for i in 0..50 {
                let codes = pq.encode(&data[i * dim..(i + 1) * dim]);
                let approx = table.distance(&codes);
                let exact_on_decoded = metric.distance(q, &pq.decode(&codes));
                assert!(
                    (approx - exact_on_decoded).abs() < 1e-2,
                    "{metric:?}: {approx} vs {exact_on_decoded}"
                );
            }
        }
    }

    #[test]
    fn fewer_points_than_centroids() {
        let data = clustered(10, 8, 2, 4);
        let params = PqTrainParams {
            subspaces: 2,
            centroids: 256,
            iterations: 5,
            seed: 0,
        };
        let pq = ProductQuantizer::train(&data, 8, Metric::L2, &params).unwrap();
        assert_eq!(pq.centroids_per_subspace(), 10);
    }

    #[test]
    fn rejects_bad_params() {
        let data = clustered(10, 8, 2, 4);
        let bad = PqTrainParams {
            subspaces: 3,
            centroids: 16,
            iterations: 5,
            seed: 0,
        };
        assert!(ProductQuantizer::train(&data, 8, Metric::L2, &bad).is_err());
        let bad = PqTrainParams {
            subspaces: 2,
            centroids: 300,
            iterations: 5,
            seed: 0,
        };
        assert!(ProductQuantizer::train(&data, 8, Metric::L2, &bad).is_err());
    }
}
