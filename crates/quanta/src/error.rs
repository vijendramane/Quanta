//! Error type shared by every Quanta API.

use std::fmt;

/// Result alias used throughout the crate.
pub type Result<T> = std::result::Result<T, Error>;

/// Everything that can go wrong inside Quanta.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// A configuration value is out of range or inconsistent.
    InvalidConfig(String),
    /// A vector has the wrong length or contains NaN / infinity / only zeros (cosine).
    InvalidVector(String),
    /// A record id is empty or too long.
    InvalidId(String),
    /// A metadata filter could not be parsed.
    InvalidFilter(String),
    /// Metadata is not valid JSON or is not a JSON object.
    InvalidMetadata(String),
    /// `insert` was called with an id that already exists.
    DuplicateId(String),
    /// The database file or its write-ahead log is damaged or not a Quanta file.
    Corrupted(String),
    /// The file was written by an incompatible version of Quanta.
    UnsupportedVersion(u32),
    /// The configuration given to `open` does not match the existing file.
    ConfigMismatch(String),
    /// Another process (or another handle) already has the database open.
    Locked(String),
    /// The operation is not available in this build (for example file storage in WebAssembly).
    Unsupported(String),
    /// Underlying I/O failure.
    Io(std::io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::InvalidConfig(m) => write!(f, "invalid configuration: {m}"),
            Error::InvalidVector(m) => write!(f, "invalid vector: {m}"),
            Error::InvalidId(m) => write!(f, "invalid id: {m}"),
            Error::InvalidFilter(m) => write!(f, "invalid filter: {m}"),
            Error::InvalidMetadata(m) => write!(f, "invalid metadata: {m}"),
            Error::DuplicateId(id) => write!(f, "id already exists: {id:?}"),
            Error::Corrupted(m) => write!(f, "database is corrupted: {m}"),
            Error::UnsupportedVersion(v) => {
                write!(f, "unsupported file format version {v}")
            }
            Error::ConfigMismatch(m) => write!(f, "configuration mismatch: {m}"),
            Error::Locked(m) => write!(f, "database is locked: {m}"),
            Error::Unsupported(m) => write!(f, "unsupported operation: {m}"),
            Error::Io(e) => write!(f, "I/O error: {e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Io(e) => Some(e),
            _ => None,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<bincode::Error> for Error {
    fn from(e: bincode::Error) -> Self {
        Error::Corrupted(format!("decode failed: {e}"))
    }
}
