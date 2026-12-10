//! A dependency-free text embedder based on feature hashing.
//!
//! [`HashEmbedder`] turns text into a fixed-size vector by hashing word
//! unigrams, word bigrams and character trigrams into buckets (the "hashing
//! trick"), using signed hashing to reduce collision bias and sub-linear term
//! weighting. The result captures **lexical** similarity (shared words, word
//! stems, typos) — not deep meaning like a neural model would.
//!
//! It exists so Quanta can do useful text search fully offline, on any
//! device, with zero model downloads. For semantic search, compute embeddings
//! with a neural model and insert those vectors instead.

/// Feature-hashing text embedder.
#[derive(Clone, Debug)]
pub struct HashEmbedder {
    dim: usize,
}

const WORD_WEIGHT: f32 = 1.0;
const BIGRAM_WEIGHT: f32 = 0.7;
const TRIGRAM_WEIGHT: f32 = 0.35;

impl HashEmbedder {
    /// Create an embedder producing `dim`-dimensional vectors (`dim > 0`).
    pub fn new(dim: usize) -> Self {
        assert!(dim > 0, "embedding dimension must be positive");
        Self { dim }
    }

    /// Output dimension.
    pub fn dim(&self) -> usize {
        self.dim
    }

    /// Embed `text`. The result is L2-normalised; empty text gives all zeros.
    pub fn embed(&self, text: &str) -> Vec<f32> {
        let mut counts: std::collections::BTreeMap<u64, f32> = std::collections::BTreeMap::new();
        let words = tokenize(text);
        for w in &words {
            *counts.entry(fnv1a(b"w", w.as_bytes())).or_default() += WORD_WEIGHT;
            let padded: Vec<char> = std::iter::once(' ')
                .chain(w.chars())
                .chain(std::iter::once(' '))
                .collect();
            for tri in padded.windows(3) {
                let s: String = tri.iter().collect();
                *counts.entry(fnv1a(b"c", s.as_bytes())).or_default() += TRIGRAM_WEIGHT;
            }
        }
        for pair in words.windows(2) {
            let s = format!("{} {}", pair[0], pair[1]);
            *counts.entry(fnv1a(b"b", s.as_bytes())).or_default() += BIGRAM_WEIGHT;
        }

        let mut v = vec![0f32; self.dim];
        for (h, weight) in counts {
            let idx = (h % self.dim as u64) as usize;
            let sign = if (h >> 63) == 0 { 1.0 } else { -1.0 };
            // Sub-linear term frequency: repeated words matter, but less and less.
            v[idx] += sign * (1.0 + weight.ln_1p());
        }
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            v.iter_mut().for_each(|x| *x /= norm);
        }
        v
    }
}

/// Lower-case alphanumeric tokens (Unicode aware).
fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_lowercase())
        .collect()
}

/// 64-bit FNV-1a with a namespace prefix, so words and n-grams never collide by construction.
fn fnv1a(namespace: &[u8], bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in namespace.iter().chain(&[0u8]).chain(bytes) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
    // Final avalanche so the top (sign) bit is well mixed.
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^ (h >> 33)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::distance::dot;

    #[test]
    fn normalised_and_deterministic() {
        let e = HashEmbedder::new(256);
        let a = e.embed("Rust makes systems programming safe");
        assert!((dot(&a, &a) - 1.0).abs() < 1e-5);
        assert_eq!(a, e.embed("Rust makes systems programming safe"));
        assert!(e.embed("").iter().all(|&x| x == 0.0));
        assert!(e.embed("  ,,, ").iter().all(|&x| x == 0.0));
    }

    #[test]
    fn related_text_is_closer() {
        let e = HashEmbedder::new(512);
        let q = e.embed("vector database search");
        let near = e.embed("searching a database of vectors");
        let far = e.embed("chocolate cake recipe with berries");
        assert!(
            dot(&q, &near) > dot(&q, &far) + 0.2,
            "{} vs {}",
            dot(&q, &near),
            dot(&q, &far)
        );
    }

    #[test]
    fn case_and_punctuation_insensitive() {
        let e = HashEmbedder::new(128);
        assert_eq!(e.embed("Hello, World!"), e.embed("hello world"));
    }
}
