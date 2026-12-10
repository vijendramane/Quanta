//! Write-ahead log.
//!
//! Every mutation is appended here *before* it is applied in memory, so a crash
//! never loses an acknowledged write. On open, records newer than the snapshot
//! are replayed. A torn or corrupted tail (e.g. power loss mid-write) is
//! detected by its checksum and cut off.
//!
//! ```text
//! file:   b"QWAL" version:u32  record*
//! record: len:u32  crc:u32  seq:u64  payload[len - 8]     (crc covers seq + payload)
//! ```

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

const WAL_MAGIC: &[u8; 4] = b"QWAL";
const WAL_VERSION: u32 = 1;
const WAL_HEADER: u64 = 8;
/// Upper bound on a single record, to reject garbage lengths quickly.
const MAX_RECORD: u32 = 512 * 1024 * 1024;

/// A logged mutation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) enum WalOp {
    Upsert {
        id: String,
        vector: Vec<f32>,
        metadata: Option<String>,
    },
    Delete {
        id: String,
    },
    TrainPq,
}

/// An open, exclusively locked log file.
pub(crate) struct Wal {
    file: File,
    len: u64,
    sync_every_write: bool,
}

impl Wal {
    /// Open or create the log, lock it, and return every valid record.
    pub fn open(path: &Path, sync_every_write: bool) -> Result<(Self, Vec<(u64, WalOp)>)> {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                return Err(Error::Locked(format!(
                    "{} is in use by another handle or process",
                    path.display()
                )));
            }
            Err(std::fs::TryLockError::Error(e)) if e.kind() == std::io::ErrorKind::Unsupported => {
            }
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }

        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        if bytes.len() < WAL_HEADER as usize {
            // New (or torn-at-creation) log: write a fresh header.
            file.set_len(0)?;
            file.seek(SeekFrom::Start(0))?;
            let mut h = Vec::with_capacity(8);
            h.extend_from_slice(WAL_MAGIC);
            h.extend_from_slice(&WAL_VERSION.to_le_bytes());
            file.write_all(&h)?;
            file.sync_all()?;
            let wal = Wal {
                file,
                len: WAL_HEADER,
                sync_every_write,
            };
            return Ok((wal, Vec::new()));
        }
        if &bytes[0..4] != WAL_MAGIC {
            return Err(Error::Corrupted(format!(
                "{} is not a Quanta write-ahead log",
                path.display()
            )));
        }
        let version = u32::from_le_bytes(bytes[4..8].try_into().expect("4 bytes"));
        if version != WAL_VERSION {
            return Err(Error::UnsupportedVersion(version));
        }

        let mut ops = Vec::new();
        let mut pos = WAL_HEADER as usize;
        while pos + 8 <= bytes.len() {
            let len = u32::from_le_bytes(bytes[pos..pos + 4].try_into().expect("4 bytes"));
            let crc = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().expect("4 bytes"));
            let body_start = pos + 8;
            let Some(body_end) = body_start.checked_add(len as usize) else {
                break;
            };
            if !(8..=MAX_RECORD).contains(&len) || body_end > bytes.len() {
                break;
            }
            let body = &bytes[body_start..body_end];
            if crc32fast::hash(body) != crc {
                break;
            }
            let seq = u64::from_le_bytes(body[0..8].try_into().expect("8 bytes"));
            let Ok(op) = bincode::deserialize::<WalOp>(&body[8..]) else {
                break;
            };
            ops.push((seq, op));
            pos = body_end;
        }
        if pos < bytes.len() {
            // Torn or corrupted tail: drop it so new records follow valid ones.
            file.set_len(pos as u64)?;
            file.sync_all()?;
        }
        file.seek(SeekFrom::Start(pos as u64))?;
        let wal = Wal {
            file,
            len: pos as u64,
            sync_every_write,
        };
        Ok((wal, ops))
    }

    /// Append a record with one `write` call.
    pub fn append(&mut self, seq: u64, op: &WalOp) -> Result<()> {
        let payload =
            bincode::serialize(op).map_err(|e| Error::Corrupted(format!("encode failed: {e}")))?;
        let mut body = Vec::with_capacity(8 + payload.len());
        body.extend_from_slice(&seq.to_le_bytes());
        body.extend_from_slice(&payload);
        let len = u32::try_from(body.len())
            .ok()
            .filter(|&l| l <= MAX_RECORD)
            .ok_or_else(|| {
                Error::InvalidVector("record too large for the write-ahead log".into())
            })?;
        let mut rec = Vec::with_capacity(8 + body.len());
        rec.extend_from_slice(&len.to_le_bytes());
        rec.extend_from_slice(&crc32fast::hash(&body).to_le_bytes());
        rec.extend_from_slice(&body);
        if let Err(e) = self.file.write_all(&rec) {
            // Roll back a partial write so the log stays valid.
            let _ = self.file.set_len(self.len);
            let _ = self.file.seek(SeekFrom::Start(self.len));
            return Err(e.into());
        }
        self.len += rec.len() as u64;
        if self.sync_every_write {
            self.file.sync_data()?;
        }
        Ok(())
    }

    /// Make every appended record durable.
    pub fn sync(&mut self) -> Result<()> {
        self.file.sync_data()?;
        Ok(())
    }

    /// Discard all records (after they were captured by a snapshot).
    pub fn reset(&mut self) -> Result<()> {
        self.file.set_len(WAL_HEADER)?;
        self.file.seek(SeekFrom::Start(WAL_HEADER))?;
        self.file.sync_all()?;
        self.len = WAL_HEADER;
        Ok(())
    }

    /// Current size in bytes.
    pub fn len(&self) -> u64 {
        self.len
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_and_replay() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.wal");
        {
            let (mut w, ops) = Wal::open(&p, false).unwrap();
            assert!(ops.is_empty());
            w.append(
                1,
                &WalOp::Upsert {
                    id: "a".into(),
                    vector: vec![1.0, 2.0],
                    metadata: None,
                },
            )
            .unwrap();
            w.append(2, &WalOp::Delete { id: "a".into() }).unwrap();
        }
        let (_w, ops) = Wal::open(&p, false).unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(ops[1], (2, WalOp::Delete { id: "a".into() }));
    }

    #[test]
    fn torn_tail_is_truncated() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.wal");
        {
            let (mut w, _) = Wal::open(&p, false).unwrap();
            w.append(1, &WalOp::TrainPq).unwrap();
            w.append(2, &WalOp::Delete { id: "zzz".into() }).unwrap();
        }
        let full = std::fs::metadata(&p).unwrap().len();
        // Simulate a crash in the middle of the second record.
        let f = OpenOptions::new().write(true).open(&p).unwrap();
        f.set_len(full - 3).unwrap();
        drop(f);
        let (mut w, ops) = Wal::open(&p, false).unwrap();
        assert_eq!(ops, vec![(1, WalOp::TrainPq)]);
        w.append(3, &WalOp::TrainPq).unwrap();
        drop(w);
        let (_w, ops) = Wal::open(&p, false).unwrap();
        assert_eq!(ops.len(), 2);
    }

    #[test]
    fn corrupted_record_stops_replay() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.wal");
        {
            let (mut w, _) = Wal::open(&p, false).unwrap();
            w.append(1, &WalOp::TrainPq).unwrap();
        }
        let mut bytes = std::fs::read(&p).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xFF;
        std::fs::write(&p, &bytes).unwrap();
        let (_w, ops) = Wal::open(&p, false).unwrap();
        assert!(ops.is_empty());
    }

    #[test]
    fn exclusive_lock() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.wal");
        let (_w, _) = Wal::open(&p, false).unwrap();
        assert!(matches!(Wal::open(&p, false), Err(Error::Locked(_))));
    }

    #[test]
    fn rejects_foreign_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.wal");
        std::fs::write(&p, b"hello world, not a wal").unwrap();
        assert!(matches!(Wal::open(&p, false), Err(Error::Corrupted(_))));
    }
}
