//! On-disk representation: snapshot file, write-ahead log and vector storage.

pub(crate) mod format;
pub mod vectors;
pub(crate) mod wal;
