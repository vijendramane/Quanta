//! Rate limiting, usage metering (per project, per day) and Prometheus metrics.

use crate::db::{Db, today};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::time::Instant;

/// Token-bucket rate limiter keyed by an arbitrary string (API key id, client address, ...).
pub struct RateLimiter {
    buckets: Mutex<HashMap<String, Bucket>>,
}

struct Bucket {
    tokens: f64,
    last: Instant,
}

impl Default for RateLimiter {
    fn default() -> Self {
        RateLimiter {
            buckets: Mutex::new(HashMap::new()),
        }
    }
}

impl RateLimiter {
    /// Take one token from `key`'s bucket (capacity `per_minute`, refilled continuously).
    /// Returns `Err(seconds_to_wait)` when empty. `per_minute == 0` disables limiting.
    pub fn check(&self, key: &str, per_minute: u32) -> Result<(), u64> {
        if per_minute == 0 {
            return Ok(());
        }
        let cap = per_minute as f64;
        let rate = cap / 60.0;
        let now = Instant::now();
        let mut map = self.buckets.lock();
        let b = map.entry(key.to_string()).or_insert(Bucket {
            tokens: cap,
            last: now,
        });
        b.tokens = (b.tokens + now.duration_since(b.last).as_secs_f64() * rate).min(cap);
        b.last = now;
        if b.tokens >= 1.0 {
            b.tokens -= 1.0;
            Ok(())
        } else {
            Err(((1.0 - b.tokens) / rate).ceil() as u64)
        }
    }

    /// Drop buckets idle long enough to be full again.
    pub fn sweep(&self) {
        let now = Instant::now();
        self.buckets
            .lock()
            .retain(|_, b| now.duration_since(b.last).as_secs() < 120);
    }
}

/// Usage counters, buffered in memory and flushed to `usage_daily`.
#[derive(Default)]
pub struct Usage {
    pending: Mutex<HashMap<(String, &'static str), i64>>,
}

pub mod metric {
    pub const SEARCHES: &str = "searches";
    pub const RECORDS_WRITTEN: &str = "records_written";
    pub const RECORDS_DELETED: &str = "records_deleted";
    pub const EMBEDDINGS: &str = "embeddings";
    pub const SNAPSHOT_DOWNLOADS: &str = "snapshot_downloads";
    pub const SYNC_REQUESTS: &str = "sync_requests";
    pub const BYTES_SERVED: &str = "bytes_served";
    pub const API_REQUESTS: &str = "api_requests";
}

impl Usage {
    pub fn add(&self, project_id: &str, metric: &'static str, amount: i64) {
        if amount != 0 {
            *self
                .pending
                .lock()
                .entry((project_id.to_string(), metric))
                .or_default() += amount;
        }
    }

    /// Write buffered counters into SQLite.
    pub fn flush(&self, db: &Db) {
        let batch: Vec<_> = std::mem::take(&mut *self.pending.lock())
            .into_iter()
            .collect();
        if batch.is_empty() {
            return;
        }
        let day = today();
        let result = db.call_blocking(|c| {
            let tx = c.transaction()?;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO usage_daily (project_id, day, metric, value) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT (project_id, day, metric) DO UPDATE SET value = value + excluded.value",
                )?;
                for ((project, m), v) in &batch {
                    stmt.execute(rusqlite::params![project, day, m, v])?;
                }
            }
            tx.commit()?;
            Ok(())
        });
        if let Err(e) = result {
            tracing::warn!("usage flush failed: {}", e.message);
            // Put the counts back so they are retried.
            let mut p = self.pending.lock();
            for (k, v) in batch {
                *p.entry(k).or_default() += v;
            }
        }
    }
}

/// Process-wide counters exposed in Prometheus text format.
#[derive(Default)]
pub struct Metrics {
    counters: Mutex<HashMap<String, f64>>,
}

impl Metrics {
    pub fn inc(&self, name: &str, labels: &[(&str, &str)], by: f64) {
        let key = series(name, labels);
        *self.counters.lock().entry(key).or_default() += by;
    }

    pub fn render(&self, gauges: &[(&str, f64)]) -> String {
        let mut out = String::new();
        let map = self.counters.lock();
        let mut keys: Vec<_> = map.keys().collect();
        keys.sort();
        let mut last_name = "";
        for k in keys {
            let name = k.split('{').next().unwrap_or(k);
            if name != last_name {
                let _ = writeln!(out, "# TYPE {name} counter");
                last_name = name;
            }
            let _ = writeln!(out, "{k} {}", map[k]);
        }
        for (name, v) in gauges {
            let _ = writeln!(out, "# TYPE {name} gauge\n{name} {v}");
        }
        out
    }
}

fn series(name: &str, labels: &[(&str, &str)]) -> String {
    if labels.is_empty() {
        return name.to_string();
    }
    let inner: Vec<String> = labels
        .iter()
        .map(|(k, v)| format!("{k}=\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\"")))
        .collect();
    format!("{name}{{{}}}", inner.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_limits_and_refills() {
        let rl = RateLimiter::default();
        for _ in 0..5 {
            assert!(rl.check("k", 5).is_ok());
        }
        let wait = rl.check("k", 5).unwrap_err();
        assert!((1..=12).contains(&wait));
        assert!(rl.check("other", 5).is_ok());
        assert!(rl.check("k", 0).is_ok());
    }

    #[test]
    fn metrics_render() {
        let m = Metrics::default();
        m.inc("quanta_http_requests_total", &[("status", "200")], 1.0);
        m.inc("quanta_http_requests_total", &[("status", "200")], 2.0);
        let text = m.render(&[("quanta_open_collections", 3.0)]);
        assert!(text.contains("quanta_http_requests_total{status=\"200\"} 3"));
        assert!(text.contains("quanta_open_collections 3"));
    }
}
