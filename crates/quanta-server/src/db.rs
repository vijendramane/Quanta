//! Metadata store: SQLite in WAL mode behind a small connection pool. Accounts, projects, keys,
//! collection registry, sync change log, jobs and usage live here; vectors live in Quanta files.

use crate::error::{ApiError, ApiResult};
use parking_lot::{Condvar, Mutex};
use rusqlite::Connection;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Schema migrations, applied in order; `PRAGMA user_version` records how many ran.
const MIGRATIONS: &[&str] = &[r#"
CREATE TABLE users (
    id               TEXT PRIMARY KEY,
    email            TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name             TEXT NOT NULL DEFAULT '',
    password_hash    TEXT,
    email_verified   INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    disabled         INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE oauth_identities (
    provider   TEXT NOT NULL,
    subject    TEXT NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (provider, subject)
);
CREATE TABLE sessions (
    token_hash   TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    user_agent   TEXT NOT NULL DEFAULT '',
    ip           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE email_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE oauth_states (
    state_hash TEXT PRIMARY KEY,
    provider   TEXT NOT NULL,
    verifier   TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE projects (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan       TEXT NOT NULL DEFAULT 'beta',
    created_at INTEGER NOT NULL
);
CREATE TABLE project_members (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members(user_id);
CREATE TABLE api_keys (
    id              TEXT PRIMARY KEY,
    project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    kind            TEXT NOT NULL,
    prefix          TEXT NOT NULL,
    key_hash        TEXT NOT NULL UNIQUE,
    collections     TEXT,
    allowed_origins TEXT,
    created_at      INTEGER NOT NULL,
    last_used_at    INTEGER,
    revoked_at      INTEGER
);
CREATE INDEX api_keys_project ON api_keys(project_id);
CREATE TABLE collections (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    dim          INTEGER NOT NULL,
    metric       TEXT NOT NULL,
    embedding    TEXT,
    config       TEXT NOT NULL,
    record_count INTEGER NOT NULL DEFAULT 0,
    seq          INTEGER NOT NULL DEFAULT 0,
    floor_seq    INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    UNIQUE (project_id, name)
);
CREATE TABLE record_changes (
    collection_id TEXT NOT NULL,
    record_id     TEXT NOT NULL,
    seq           INTEGER NOT NULL,
    deleted       INTEGER NOT NULL,
    changed_at    INTEGER NOT NULL,
    PRIMARY KEY (collection_id, record_id)
) WITHOUT ROWID;
CREATE INDEX record_changes_seq ON record_changes(collection_id, seq);
CREATE TABLE jobs (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL,
    kind          TEXT NOT NULL,
    status        TEXT NOT NULL,
    total         INTEGER NOT NULL DEFAULT 0,
    processed     INTEGER NOT NULL DEFAULT 0,
    failed        INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    created_by    TEXT,
    created_at    INTEGER NOT NULL,
    finished_at   INTEGER
);
CREATE INDEX jobs_project ON jobs(project_id, created_at);
CREATE TABLE usage_daily (
    project_id TEXT NOT NULL,
    day        TEXT NOT NULL,
    metric     TEXT NOT NULL,
    value      INTEGER NOT NULL,
    PRIMARY KEY (project_id, day, metric)
) WITHOUT ROWID;
CREATE TABLE audit_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT,
    user_id    TEXT,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT '',
    ip         TEXT NOT NULL DEFAULT '',
    at         INTEGER NOT NULL
);
CREATE INDEX audit_project ON audit_events(project_id, at);
"#];

/// A pool of SQLite connections; blocking work runs on Tokio's blocking threads.
#[derive(Clone)]
pub struct Db {
    inner: Arc<PoolInner>,
}

struct PoolInner {
    path: PathBuf,
    conns: Mutex<Vec<Connection>>,
    available: Condvar,
}

fn open_conn(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_secs(10))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(conn)
}

impl Db {
    /// Open (creating if needed) and migrate the database.
    pub fn open(path: &Path, pool_size: usize) -> Result<Db, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let mut first =
            open_conn(path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
        migrate(&mut first).map_err(|e| format!("database migration failed: {e}"))?;
        let mut conns = vec![first];
        for _ in 1..pool_size.max(1) {
            conns.push(open_conn(path).map_err(|e| e.to_string())?);
        }
        Ok(Db {
            inner: Arc::new(PoolInner {
                path: path.to_path_buf(),
                conns: Mutex::new(conns),
                available: Condvar::new(),
            }),
        })
    }

    pub fn path(&self) -> &Path {
        &self.inner.path
    }

    /// Run `f` with a pooled connection on a blocking thread.
    pub async fn call<T, F>(&self, f: F) -> ApiResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> ApiResult<T> + Send + 'static,
    {
        let db = self.clone();
        tokio::task::spawn_blocking(move || db.call_blocking(f)).await?
    }

    /// Run `f` with a pooled connection on the current thread.
    pub fn call_blocking<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> ApiResult<T>,
    ) -> ApiResult<T> {
        let mut conn = {
            let mut guard = self.inner.conns.lock();
            loop {
                if let Some(c) = guard.pop() {
                    break c;
                }
                self.inner.available.wait(&mut guard);
            }
        };
        let result = f(&mut conn);
        self.inner.conns.lock().push(conn);
        self.inner.available.notify_one();
        result
    }

    /// Consistent online backup of the metadata database to `dest`.
    pub fn backup_to(&self, dest: &Path) -> ApiResult<()> {
        let dest = dest.to_string_lossy().to_string();
        self.call_blocking(move |c| {
            c.execute("VACUUM INTO ?1", [dest])
                .map_err(ApiError::from)?;
            Ok(())
        })
    }
}

fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let current = conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? as usize;
    if current > MIGRATIONS.len() {
        return Err(rusqlite::Error::InvalidParameterName(format!(
            "database schema version {current} is newer than this server ({}); upgrade the server",
            MIGRATIONS.len()
        )));
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.execute_batch(&format!("PRAGMA user_version = {}", i + 1))?;
        tx.commit()?;
        tracing::info!("applied database migration {}", i + 1);
    }
    Ok(())
}

/// Seconds since the Unix epoch.
pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Today's date (UTC) as `YYYY-MM-DD`.
pub fn today() -> String {
    let d = time::OffsetDateTime::now_utc().date();
    format!("{:04}-{:02}-{:02}", d.year(), u8::from(d.month()), d.day())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_and_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.sqlite3");
        let db = Db::open(&path, 2).unwrap();
        let v: i64 = db
            .call_blocking(|c| Ok(c.query_row("PRAGMA user_version", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(v as usize, MIGRATIONS.len());
        drop(db);
        Db::open(&path, 1).unwrap();
        let backup = dir.path().join("backup.sqlite3");
        Db::open(&path, 1).unwrap().backup_to(&backup).unwrap();
        assert!(backup.exists());
    }
}
