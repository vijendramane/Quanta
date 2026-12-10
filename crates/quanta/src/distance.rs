//! Distance metrics and SIMD kernels.
//!
//! Two primitive kernels, [`dot`] and [`l2_squared`], power every metric.
//! Each has a portable scalar version plus SIMD versions that are chosen
//! automatically:
//!
//! | target            | kernel          | how it is selected                 |
//! |-------------------|-----------------|------------------------------------|
//! | x86_64            | AVX2 + FMA      | runtime CPU detection              |
//! | aarch64 (Pi, phones) | NEON         | always (NEON is part of aarch64)   |
//! | wasm32            | SIMD128         | compile with `+simd128`            |
//! | anything else     | scalar (unrolled, auto-vectorised) |                   |

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// How closeness between two vectors is measured.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Metric {
    /// Cosine distance `1 - cos(a, b)`, in `[0, 2]`. Vectors are normalised on insert.
    Cosine,
    /// Negative inner product `-(a · b)`; smaller is closer.
    Dot,
    /// Euclidean distance `‖a - b‖`.
    L2,
}

impl Metric {
    /// Parse a metric name (`cosine`, `dot` / `ip`, `l2` / `euclidean`).
    pub fn parse(name: &str) -> Result<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "cosine" | "cos" => Ok(Metric::Cosine),
            "dot" | "ip" | "inner_product" | "innerproduct" => Ok(Metric::Dot),
            "l2" | "euclidean" => Ok(Metric::L2),
            other => Err(Error::InvalidConfig(format!(
                "unknown metric {other:?} (expected cosine, dot or l2)"
            ))),
        }
    }

    /// Lower-case name of the metric.
    pub fn name(self) -> &'static str {
        match self {
            Metric::Cosine => "cosine",
            Metric::Dot => "dot",
            Metric::L2 => "l2",
        }
    }

    /// Internal distance between two *prepared* vectors (see [`Metric::prepare`]).
    /// Smaller is closer. For L2 this is the squared distance (cheaper, same order).
    #[inline]
    pub fn distance(self, a: &[f32], b: &[f32]) -> f32 {
        match self {
            Metric::L2 => l2_squared(a, b),
            Metric::Dot => -dot(a, b),
            Metric::Cosine => 1.0 - dot(a, b),
        }
    }

    /// Convert an internal distance into the value reported to users.
    #[inline]
    pub fn finalize(self, internal: f32) -> f32 {
        match self {
            Metric::L2 => internal.max(0.0).sqrt(),
            Metric::Dot | Metric::Cosine => internal,
        }
    }

    /// Validate a vector and convert it into the form stored in the index
    /// (unit length for cosine, unchanged otherwise).
    pub fn prepare(self, v: &[f32], dim: usize) -> Result<Vec<f32>> {
        if v.len() != dim {
            return Err(Error::InvalidVector(format!(
                "expected {dim} dimensions, got {}",
                v.len()
            )));
        }
        if let Some(pos) = v.iter().position(|x| !x.is_finite()) {
            return Err(Error::InvalidVector(format!(
                "component {pos} is not a finite number"
            )));
        }
        let mut out = v.to_vec();
        if self == Metric::Cosine {
            let norm = dot(&out, &out).sqrt();
            if norm <= f32::EPSILON {
                return Err(Error::InvalidVector(
                    "cannot use an all-zero vector with the cosine metric".into(),
                ));
            }
            let inv = 1.0 / norm;
            out.iter_mut().for_each(|x| *x *= inv);
        }
        Ok(out)
    }
}

/// Name of the SIMD kernel used on this machine (for diagnostics).
pub fn simd_kernel() -> &'static str {
    #[cfg(target_arch = "x86_64")]
    {
        if x86::available() {
            return "avx2+fma";
        }
    }
    #[cfg(target_arch = "aarch64")]
    {
        return "neon";
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        return "wasm-simd128";
    }
    #[allow(unreachable_code)]
    "scalar"
}

/// Inner product `a · b`. Panics in debug builds if lengths differ.
#[inline]
pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(a.len(), b.len());
    #[cfg(target_arch = "x86_64")]
    {
        if x86::available() {
            // SAFETY: the CPU supports AVX2 and FMA (checked at runtime).
            return unsafe { x86::dot(a, b) };
        }
    }
    #[cfg(target_arch = "aarch64")]
    {
        // SAFETY: NEON is mandatory on aarch64.
        return unsafe { neon::dot(a, b) };
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        return wasm::dot(a, b);
    }
    #[allow(unreachable_code)]
    scalar::dot(a, b)
}

/// Squared Euclidean distance `‖a - b‖²`. Panics in debug builds if lengths differ.
#[inline]
pub fn l2_squared(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(a.len(), b.len());
    #[cfg(target_arch = "x86_64")]
    {
        if x86::available() {
            // SAFETY: the CPU supports AVX2 and FMA (checked at runtime).
            return unsafe { x86::l2_squared(a, b) };
        }
    }
    #[cfg(target_arch = "aarch64")]
    {
        // SAFETY: NEON is mandatory on aarch64.
        return unsafe { neon::l2_squared(a, b) };
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        return wasm::l2_squared(a, b);
    }
    #[allow(unreachable_code)]
    scalar::l2_squared(a, b)
}

/// Portable kernels. Eight independent accumulators let the compiler vectorise
/// the loop and hide floating-point latency.
pub mod scalar {
    /// Scalar inner product.
    pub fn dot(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (a, b) = (&a[..n], &b[..n]);
        let mut acc = [0.0f32; 8];
        let chunks = n / 8;
        for c in 0..chunks {
            let i = c * 8;
            for l in 0..8 {
                acc[l] += a[i + l] * b[i + l];
            }
        }
        let mut sum = acc.iter().sum::<f32>();
        for i in chunks * 8..n {
            sum += a[i] * b[i];
        }
        sum
    }

    /// Scalar squared Euclidean distance.
    pub fn l2_squared(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (a, b) = (&a[..n], &b[..n]);
        let mut acc = [0.0f32; 8];
        let chunks = n / 8;
        for c in 0..chunks {
            let i = c * 8;
            for l in 0..8 {
                let d = a[i + l] - b[i + l];
                acc[l] += d * d;
            }
        }
        let mut sum = acc.iter().sum::<f32>();
        for i in chunks * 8..n {
            let d = a[i] - b[i];
            sum += d * d;
        }
        sum
    }
}

#[cfg(target_arch = "x86_64")]
mod x86 {
    use std::arch::x86_64::*;

    #[inline]
    pub fn available() -> bool {
        // `is_x86_feature_detected!` caches its result, so this is a cheap load.
        is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma")
    }

    #[inline]
    #[target_feature(enable = "avx2,fma")]
    fn hsum(v: __m256) -> f32 {
        let lo = _mm256_castps256_ps128(v);
        let hi = _mm256_extractf128_ps(v, 1);
        let s = _mm_add_ps(lo, hi);
        let shuf = _mm_movehdup_ps(s);
        let sums = _mm_add_ps(s, shuf);
        let shuf = _mm_movehl_ps(shuf, sums);
        _mm_cvtss_f32(_mm_add_ss(sums, shuf))
    }

    #[target_feature(enable = "avx2,fma")]
    pub unsafe fn dot(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (pa, pb) = (a.as_ptr(), b.as_ptr());
        let mut i = 0;
        let mut acc0 = _mm256_setzero_ps();
        let mut acc1 = _mm256_setzero_ps();
        let mut acc2 = _mm256_setzero_ps();
        let mut acc3 = _mm256_setzero_ps();
        // SAFETY: every load reads 8 floats starting at an index < n - 7.
        unsafe {
            while i + 32 <= n {
                acc0 =
                    _mm256_fmadd_ps(_mm256_loadu_ps(pa.add(i)), _mm256_loadu_ps(pb.add(i)), acc0);
                acc1 = _mm256_fmadd_ps(
                    _mm256_loadu_ps(pa.add(i + 8)),
                    _mm256_loadu_ps(pb.add(i + 8)),
                    acc1,
                );
                acc2 = _mm256_fmadd_ps(
                    _mm256_loadu_ps(pa.add(i + 16)),
                    _mm256_loadu_ps(pb.add(i + 16)),
                    acc2,
                );
                acc3 = _mm256_fmadd_ps(
                    _mm256_loadu_ps(pa.add(i + 24)),
                    _mm256_loadu_ps(pb.add(i + 24)),
                    acc3,
                );
                i += 32;
            }
            while i + 8 <= n {
                acc0 =
                    _mm256_fmadd_ps(_mm256_loadu_ps(pa.add(i)), _mm256_loadu_ps(pb.add(i)), acc0);
                i += 8;
            }
        }
        let acc = _mm256_add_ps(_mm256_add_ps(acc0, acc1), _mm256_add_ps(acc2, acc3));
        let mut sum = hsum(acc);
        while i < n {
            sum += a[i] * b[i];
            i += 1;
        }
        sum
    }

    #[target_feature(enable = "avx2,fma")]
    pub unsafe fn l2_squared(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (pa, pb) = (a.as_ptr(), b.as_ptr());
        let mut i = 0;
        let mut acc0 = _mm256_setzero_ps();
        let mut acc1 = _mm256_setzero_ps();
        // SAFETY: every load reads 8 floats starting at an index < n - 7.
        unsafe {
            while i + 16 <= n {
                let d0 = _mm256_sub_ps(_mm256_loadu_ps(pa.add(i)), _mm256_loadu_ps(pb.add(i)));
                let d1 = _mm256_sub_ps(
                    _mm256_loadu_ps(pa.add(i + 8)),
                    _mm256_loadu_ps(pb.add(i + 8)),
                );
                acc0 = _mm256_fmadd_ps(d0, d0, acc0);
                acc1 = _mm256_fmadd_ps(d1, d1, acc1);
                i += 16;
            }
            while i + 8 <= n {
                let d = _mm256_sub_ps(_mm256_loadu_ps(pa.add(i)), _mm256_loadu_ps(pb.add(i)));
                acc0 = _mm256_fmadd_ps(d, d, acc0);
                i += 8;
            }
        }
        let mut sum = hsum(_mm256_add_ps(acc0, acc1));
        while i < n {
            let d = a[i] - b[i];
            sum += d * d;
            i += 1;
        }
        sum
    }
}

#[cfg(target_arch = "aarch64")]
mod neon {
    use std::arch::aarch64::*;

    #[target_feature(enable = "neon")]
    pub unsafe fn dot(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (pa, pb) = (a.as_ptr(), b.as_ptr());
        let mut i = 0;
        let mut acc0 = vdupq_n_f32(0.0);
        let mut acc1 = vdupq_n_f32(0.0);
        let mut acc2 = vdupq_n_f32(0.0);
        let mut acc3 = vdupq_n_f32(0.0);
        // SAFETY: every load reads 4 floats starting at an index < n - 3.
        unsafe {
            while i + 16 <= n {
                acc0 = vfmaq_f32(acc0, vld1q_f32(pa.add(i)), vld1q_f32(pb.add(i)));
                acc1 = vfmaq_f32(acc1, vld1q_f32(pa.add(i + 4)), vld1q_f32(pb.add(i + 4)));
                acc2 = vfmaq_f32(acc2, vld1q_f32(pa.add(i + 8)), vld1q_f32(pb.add(i + 8)));
                acc3 = vfmaq_f32(acc3, vld1q_f32(pa.add(i + 12)), vld1q_f32(pb.add(i + 12)));
                i += 16;
            }
            while i + 4 <= n {
                acc0 = vfmaq_f32(acc0, vld1q_f32(pa.add(i)), vld1q_f32(pb.add(i)));
                i += 4;
            }
        }
        let acc = vaddq_f32(vaddq_f32(acc0, acc1), vaddq_f32(acc2, acc3));
        let mut sum = vaddvq_f32(acc);
        while i < n {
            sum += a[i] * b[i];
            i += 1;
        }
        sum
    }

    #[target_feature(enable = "neon")]
    pub unsafe fn l2_squared(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (pa, pb) = (a.as_ptr(), b.as_ptr());
        let mut i = 0;
        let mut acc0 = vdupq_n_f32(0.0);
        let mut acc1 = vdupq_n_f32(0.0);
        // SAFETY: every load reads 4 floats starting at an index < n - 3.
        unsafe {
            while i + 8 <= n {
                let d0 = vsubq_f32(vld1q_f32(pa.add(i)), vld1q_f32(pb.add(i)));
                let d1 = vsubq_f32(vld1q_f32(pa.add(i + 4)), vld1q_f32(pb.add(i + 4)));
                acc0 = vfmaq_f32(acc0, d0, d0);
                acc1 = vfmaq_f32(acc1, d1, d1);
                i += 8;
            }
            while i + 4 <= n {
                let d = vsubq_f32(vld1q_f32(pa.add(i)), vld1q_f32(pb.add(i)));
                acc0 = vfmaq_f32(acc0, d, d);
                i += 4;
            }
        }
        let mut sum = vaddvq_f32(vaddq_f32(acc0, acc1));
        while i < n {
            let d = a[i] - b[i];
            sum += d * d;
            i += 1;
        }
        sum
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod wasm {
    use core::arch::wasm32::*;

    #[inline]
    fn hsum(v: v128) -> f32 {
        f32x4_extract_lane::<0>(v)
            + f32x4_extract_lane::<1>(v)
            + f32x4_extract_lane::<2>(v)
            + f32x4_extract_lane::<3>(v)
    }

    pub fn dot(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (pa, pb) = (a.as_ptr(), b.as_ptr());
        let mut i = 0;
        let mut acc0 = f32x4_splat(0.0);
        let mut acc1 = f32x4_splat(0.0);
        // SAFETY: every load reads 4 floats starting at an index < n - 3;
        // v128_load tolerates unaligned addresses.
        unsafe {
            while i + 8 <= n {
                let x0 = v128_load(pa.add(i) as *const v128);
                let y0 = v128_load(pb.add(i) as *const v128);
                let x1 = v128_load(pa.add(i + 4) as *const v128);
                let y1 = v128_load(pb.add(i + 4) as *const v128);
                acc0 = f32x4_add(acc0, f32x4_mul(x0, y0));
                acc1 = f32x4_add(acc1, f32x4_mul(x1, y1));
                i += 8;
            }
            while i + 4 <= n {
                let x = v128_load(pa.add(i) as *const v128);
                let y = v128_load(pb.add(i) as *const v128);
                acc0 = f32x4_add(acc0, f32x4_mul(x, y));
                i += 4;
            }
        }
        let mut sum = hsum(f32x4_add(acc0, acc1));
        while i < n {
            sum += a[i] * b[i];
            i += 1;
        }
        sum
    }

    pub fn l2_squared(a: &[f32], b: &[f32]) -> f32 {
        let n = a.len().min(b.len());
        let (pa, pb) = (a.as_ptr(), b.as_ptr());
        let mut i = 0;
        let mut acc = f32x4_splat(0.0);
        // SAFETY: as above.
        unsafe {
            while i + 4 <= n {
                let d = f32x4_sub(
                    v128_load(pa.add(i) as *const v128),
                    v128_load(pb.add(i) as *const v128),
                );
                acc = f32x4_add(acc, f32x4_mul(d, d));
                i += 4;
            }
        }
        let mut sum = hsum(acc);
        while i < n {
            let d = a[i] - b[i];
            sum += d * d;
            i += 1;
        }
        sum
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Rng;

    fn random_vec(rng: &mut Rng, n: usize) -> Vec<f32> {
        (0..n).map(|_| rng.gaussian()).collect()
    }

    fn naive_dot(a: &[f32], b: &[f32]) -> f64 {
        a.iter().zip(b).map(|(x, y)| *x as f64 * *y as f64).sum()
    }

    fn naive_l2(a: &[f32], b: &[f32]) -> f64 {
        a.iter()
            .zip(b)
            .map(|(x, y)| (*x as f64 - *y as f64).powi(2))
            .sum()
    }

    #[test]
    fn simd_matches_reference_for_all_lengths() {
        let mut rng = Rng::new(11);
        for n in 0..300 {
            let a = random_vec(&mut rng, n);
            let b = random_vec(&mut rng, n);
            let tol = 1e-3 * (n as f64 + 1.0);
            assert!(
                (dot(&a, &b) as f64 - naive_dot(&a, &b)).abs() < tol,
                "dot n={n}"
            );
            assert!(
                (l2_squared(&a, &b) as f64 - naive_l2(&a, &b)).abs() < tol,
                "l2 n={n}"
            );
            assert!((scalar::dot(&a, &b) as f64 - naive_dot(&a, &b)).abs() < tol);
            assert!((scalar::l2_squared(&a, &b) as f64 - naive_l2(&a, &b)).abs() < tol);
        }
    }

    #[test]
    fn unaligned_slices() {
        let mut rng = Rng::new(5);
        let a = random_vec(&mut rng, 133);
        let b = random_vec(&mut rng, 133);
        for off in 0..5 {
            let (x, y) = (&a[off..off + 100], &b[off..off + 100]);
            assert!((dot(x, y) as f64 - naive_dot(x, y)).abs() < 1e-2);
        }
    }

    #[test]
    fn metric_semantics() {
        let m = Metric::Cosine;
        let a = m.prepare(&[3.0, 4.0], 2).unwrap();
        assert!((a[0] - 0.6).abs() < 1e-6 && (a[1] - 0.8).abs() < 1e-6);
        assert!(m.distance(&a, &a).abs() < 1e-6);
        let b = m.prepare(&[-3.0, -4.0], 2).unwrap();
        assert!((m.distance(&a, &b) - 2.0).abs() < 1e-6);

        assert_eq!(
            Metric::L2.finalize(Metric::L2.distance(&[0.0, 0.0], &[3.0, 4.0])),
            5.0
        );
        assert_eq!(Metric::Dot.distance(&[1.0, 2.0], &[3.0, 4.0]), -11.0);
    }

    #[test]
    fn prepare_rejects_bad_vectors() {
        assert!(Metric::L2.prepare(&[1.0], 2).is_err());
        assert!(Metric::L2.prepare(&[1.0, f32::NAN], 2).is_err());
        assert!(Metric::Dot.prepare(&[f32::INFINITY, 0.0], 2).is_err());
        assert!(Metric::Cosine.prepare(&[0.0, 0.0], 2).is_err());
        assert!(Metric::L2.prepare(&[0.0, 0.0], 2).is_ok());
    }

    #[test]
    fn metric_parse() {
        assert_eq!(Metric::parse("Cosine").unwrap(), Metric::Cosine);
        assert_eq!(Metric::parse("ip").unwrap(), Metric::Dot);
        assert_eq!(Metric::parse("euclidean").unwrap(), Metric::L2);
        assert!(Metric::parse("manhattan").is_err());
    }
}
