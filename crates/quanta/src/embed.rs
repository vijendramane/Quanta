//! A dependency-free text embedder based on feature hashing.
//!
//! [`HashEmbedder`] turns text into a fixed-size vector by hashing word
//! unigrams, word bigrams and character trigrams into buckets (the "hashing
//! trick"). Stop-words are dropped, words are lightly stemmed, hashing is
//! signed to cancel collision bias, and term weights are sub-linear. The result captures **lexical** similarity (shared words, word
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
const BIGRAM_WEIGHT: f32 = 0.5;
/// Total weight shared by all character trigrams of one word, so long words
/// do not drown out the word-level signal.
const TRIGRAMS_PER_WORD_WEIGHT: f32 = 0.6;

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

    /// Embed `text`. The result is L2-normalised; text without content words
    /// (empty, punctuation, only stop-words) gives all zeros.
    pub fn embed(&self, text: &str) -> Vec<f32> {
        let mut counts: std::collections::BTreeMap<u64, f32> = std::collections::BTreeMap::new();
        let words = tokenize(text);
        for w in &words {
            *counts.entry(fnv1a(b"w", w.as_bytes())).or_default() += WORD_WEIGHT;
            let padded: Vec<char> = std::iter::once(' ')
                .chain(w.chars())
                .chain(std::iter::once(' '))
                .collect();
            let n_tri = padded.len().saturating_sub(2).max(1) as f32;
            for tri in padded.windows(3) {
                let s: String = tri.iter().collect();
                *counts.entry(fnv1a(b"c", s.as_bytes())).or_default() +=
                    TRIGRAMS_PER_WORD_WEIGHT / n_tri;
            }
        }
        for pair in words.windows(2) {
            let s = format!("{} {}", pair[0], pair[1]);
            *counts.entry(fnv1a(b"b", s.as_bytes())).or_default() += BIGRAM_WEIGHT;
        }

        let mut v = vec![0f32; self.dim];
        for (h, weight) in counts {
            // Sub-linear term frequency: repeated words matter, but less and less.
            let w = weight.ln_1p() * std::f32::consts::FRAC_1_SQRT_2;
            // Each feature lands in two signed buckets: genuine matches add up on
            // both, while accidental collisions with other features average out.
            for probe in [h, h.rotate_left(32).wrapping_mul(0x9E37_79B9_7F4A_7C15)] {
                let idx = (probe % self.dim as u64) as usize;
                let sign = if (probe >> 63) == 0 { 1.0 } else { -1.0 };
                v[idx] += sign * w;
            }
        }
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            v.iter_mut().for_each(|x| *x /= norm);
        }
        v
    }
}

/// Common English function words that carry little meaning.
const STOP_WORDS: &[&str] = &[
    "a", "about", "after", "all", "also", "an", "and", "any", "are", "as", "at", "be", "been",
    "before", "being", "but", "by", "can", "could", "did", "do", "does", "each", "for", "from",
    "had", "has", "have", "he", "her", "his", "how", "i", "if", "in", "into", "is", "it", "its",
    "just", "me", "more", "most", "my", "no", "not", "of", "on", "once", "only", "or", "other",
    "our", "out", "over", "own", "same", "she", "so", "some", "such", "than", "that", "the",
    "their", "them", "then", "there", "these", "they", "this", "those", "through", "to", "too",
    "under", "until", "up", "very", "was", "we", "were", "what", "when", "where", "which", "while",
    "who", "why", "will", "with", "would", "you", "your",
];

/// Very light suffix stripping so "searching", "searches" and "search" share a feature.
fn stem(word: &str) -> String {
    for suffix in [
        "ingly", "edly", "ing", "ies", "ied", "ers", "er", "es", "ed", "ly", "s",
    ] {
        if let Some(base) = word.strip_suffix(suffix)
            && base.chars().count() >= 3
            && !(suffix == "s"
                && (base.ends_with('s') || base.ends_with('u') || base.ends_with('i')))
        {
            return match suffix {
                "ies" | "ied" => format!("{base}y"),
                // "running" -> "runn" -> "run", "stopped" -> "stop"
                "ing" | "ed" | "er" | "ers" => undouble(base),
                _ => base.to_string(),
            };
        }
    }
    word.to_string()
}

fn undouble(base: &str) -> String {
    let chars: Vec<char> = base.chars().collect();
    let n = chars.len();
    if n >= 4 && chars[n - 1] == chars[n - 2] && !"aeiouslz".contains(chars[n - 1]) {
        chars[..n - 1].iter().collect()
    } else {
        base.to_string()
    }
}

/// Lower-case alphanumeric content words, stemmed (Unicode aware).
fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_lowercase())
        .filter(|t| !STOP_WORDS.contains(&t.as_str()))
        .map(|t| stem(&t))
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
    fn stemming_and_stop_words() {
        assert_eq!(stem("searching"), "search");
        assert_eq!(stem("databases"), "databas");
        assert_eq!(stem("database"), "database");
        assert_eq!(stem("stories"), "story");
        assert_eq!(stem("glass"), "glass");
        assert_eq!(stem("is"), "is");
        assert_eq!(stem("running"), "run");
        assert_eq!(stem("runners"), "run");
        assert_eq!(stem("stopped"), "stop");
        assert_eq!(stem("falling"), "fall");
        assert_eq!(tokenize("The cat is on the mat"), vec!["cat", "mat"]);
        let e = HashEmbedder::new(64);
        assert!(e.embed("the and of").iter().all(|&x| x == 0.0));
    }

    #[test]
    fn case_and_punctuation_insensitive() {
        let e = HashEmbedder::new(128);
        assert_eq!(e.embed("Hello, World!"), e.embed("hello world"));
    }
}
