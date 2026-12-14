//! Consistent backups of the metadata database and every collection.
//!
//! A backup directory contains `quanta.sqlite3`, `collections/<id>.qdb` and `manifest.json`.
//! To restore: stop the server, copy `quanta.sqlite3` and `collections/` into the data
//! directory (replacing what is there), and start the server.

use crate::state::AppState;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const PREFIX: &str = "quanta-backup-"; 
 
/// Write a complete backup into `out` (created if needed; must be empty).
/// Safe while the server is running when called from inside the server process. 
pub fn write(state: &AppState, out: &Path) -> Result<usize, String> { 
    if out.exists()
        && std::fs::read_dir(out)
            .map(|mut d| d.next().is_some())
            .unwrap_or(false)
    {
        return Err(format!(
            "{} is not empty; choose a new directory",
            out.display()
        ));
    }
    std::fs::create_dir_all(out.join("collections")).map_err(|e| e.to_string())?;
    // Metadata first, collections second: collection files may then be slightly newer than
    // the change log, which the server repairs on open (the safe direction).
    state.usage.flush(&state.db);
    state
        .db
        .backup_to(&out.join("quanta.sqlite3"))
        .map_err(|e| e.message)?;
    let n = state
        .store
        .backup_to(&out.join("collections"))
        .map_err(|e| e.message)?;
    let manifest = serde_json::json!({
        "format": 1,
        "version": env!("CARGO_PKG_VERSION"),
        "created_at": crate::db::now(),
        "collections": n, 
    });
    std::fs::write(out.join("manifest.json"), manifest.to_string()).map_err(|e| e.to_string())?;
    Ok(n)
}

/// Existing scheduled backups in `root`, oldest first.
pub fn list(root: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(root)
        .map(|d| {
            d.filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| {
                    p.is_dir()
                        && p.join("manifest.json").exists()
                        && p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with(PREFIX))
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// Run a scheduled backup if one is due. Returns the new backup's path when one was made.
pub fn run_if_due(state: &AppState) -> Result<Option<PathBuf>, String> {
    let cfg = &state.cfg.backup;
    let Some(root) = &cfg.dir else {
        return Ok(None);
    };
    std::fs::create_dir_all(root).map_err(|e| format!("cannot create {}: {e}", root.display()))?;
    let existing = list(root);
    let interval = Duration::from_secs(cfg.interval_hours * 3600);
    if let Some(last) = existing.last() {
        let made = std::fs::metadata(last.join("manifest.json"))
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        if made.elapsed().unwrap_or_default() < interval {
            return Ok(None);
        }
    }
    let now = time::OffsetDateTime::now_utc();
    let name = format!(
        "{PREFIX}{:04}{:02}{:02}-{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let partial = root.join(format!(".{name}.partial"));
    let _ = std::fs::remove_dir_all(&partial);
    let n = match write(state, &partial) {
        Ok(n) => n,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&partial);
            return Err(e);
        }
    };
    let dest = root.join(&name);
    std::fs::rename(&partial, &dest).map_err(|e| e.to_string())?;
    tracing::info!(path = %dest.display(), collections = n, "backup written");
    // Retention.
    let all = list(root);
    if all.len() > cfg.keep {
        for old in &all[..all.len() - cfg.keep] {
            match std::fs::remove_dir_all(old) {
                Ok(()) => tracing::info!(path = %old.display(), "old backup removed"),
                Err(e) => tracing::warn!(path = %old.display(), "cannot remove old backup: {e}"),
            }
        }
    }
    Ok(Some(dest))
}
