//! The single-file snapshot format.
//!
//! ```text
//! offset 0    header (128 bytes, little-endian)
//!               0  magic        b"QUANTADB"
//!               8  version      u32
//!              12  dim          u32
//!              16  rows         u64   vectors stored (deleted rows included)
//!              24  vec_offset   u64   64-byte aligned
//!              32  vec_len      u64
//!              40  state_offset u64
//!              48  state_len    u64
//!              56  vec_crc      u32   CRC-32 of the vector section
//!              60  state_crc    u32   CRC-32 of the state section
//!              64  header_crc   u32   CRC-32 of bytes 0..64
//!              68  reserved (zero)
//! vec_offset  vectors: rows × dim × f32 (little-endian), memory-mappable
//! state_off   state: bincode-encoded ids, metadata, graph, PQ codebooks and codes
//! ```
//!
//! The same bytes are produced by `Database::to_bytes`, so a file written by
//! the native library can be loaded in the browser and vice-versa.

use std::io::{Seek, SeekFrom, Write};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::hnsw::Hnsw;
use crate::pq::ProductQuantizer;
use crate::rng::Rng;
use crate::storage::vectors::VectorStore;

/// File magic.
pub const MAGIC: &[u8; 8] = b"QUANTADB";
/// Current format version.
pub const VERSION: u32 = 1;
/// Header size in bytes.
pub const HEADER_LEN: usize = 128;
const ALIGN: u64 = 64;

/// Everything except the raw vectors.
#[derive(Serialize, Deserialize)]
pub(crate) struct State {
    pub config_json: String,
    pub ids: Vec<String>,
    pub metadata: Vec<Option<String>>,
    pub deleted: Vec<bool>,
    pub hnsw: Hnsw,
    pub pq: Option<ProductQuantizer>,
    pub codes: Vec<u8>,
    pub last_seq: u64,
    pub rng: Rng,
}

/// Borrowing twin of [`State`] used when writing; must keep the same field order and types.
#[derive(Serialize)]
pub(crate) struct StateRef<'a> {
    pub config_json: String,
    pub ids: &'a Vec<String>,
    pub metadata: Vec<Option<String>>,
    pub deleted: &'a Vec<bool>,
    pub hnsw: &'a Hnsw,
    pub pq: &'a Option<ProductQuantizer>,
    pub codes: &'a Vec<u8>,
    pub last_seq: u64,
    pub rng: &'a Rng,
}

/// Decoded header.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Header {
    pub dim: u32,
    pub rows: u64,
    pub vec_offset: u64,
    pub vec_len: u64,
    pub state_offset: u64,
    pub state_len: u64,
    pub vec_crc: u32,
    pub state_crc: u32,
}

impl Header {
    fn encode(&self) -> [u8; HEADER_LEN] {
        let mut b = [0u8; HEADER_LEN];
        b[0..8].copy_from_slice(MAGIC);
        b[8..12].copy_from_slice(&VERSION.to_le_bytes());
        b[12..16].copy_from_slice(&self.dim.to_le_bytes());
        b[16..24].copy_from_slice(&self.rows.to_le_bytes());
        b[24..32].copy_from_slice(&self.vec_offset.to_le_bytes());
        b[32..40].copy_from_slice(&self.vec_len.to_le_bytes());
        b[40..48].copy_from_slice(&self.state_offset.to_le_bytes());
        b[48..56].copy_from_slice(&self.state_len.to_le_bytes());
        b[56..60].copy_from_slice(&self.vec_crc.to_le_bytes());
        b[60..64].copy_from_slice(&self.state_crc.to_le_bytes());
        let crc = crc32fast::hash(&b[0..64]);
        b[64..68].copy_from_slice(&crc.to_le_bytes());
        b
    }

    /// Decode and validate a header. `file_len` bounds-checks the sections.
    pub fn decode(b: &[u8], file_len: u64) -> Result<Self> {
        if b.len() < HEADER_LEN || &b[0..8] != MAGIC {
            return Err(Error::Corrupted(
                "not a Quanta database (bad magic bytes)".into(),
            ));
        }
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().expect("4 bytes"));
        let u64_at = |o: usize| u64::from_le_bytes(b[o..o + 8].try_into().expect("8 bytes"));
        let version = u32_at(8);
        if version != VERSION {
            return Err(Error::UnsupportedVersion(version));
        }
        if crc32fast::hash(&b[0..64]) != u32_at(64) {
            return Err(Error::Corrupted("header checksum mismatch".into()));
        }
        let h = Header {
            dim: u32_at(12),
            rows: u64_at(16),
            vec_offset: u64_at(24),
            vec_len: u64_at(32),
            state_offset: u64_at(40),
            state_len: u64_at(48),
            vec_crc: u32_at(56),
            state_crc: u32_at(60),
        };
        let expected_vec_len = h
            .rows
            .checked_mul(h.dim as u64)
            .and_then(|x| x.checked_mul(4));
        let vec_end = h.vec_offset.checked_add(h.vec_len);
        let state_end = h.state_offset.checked_add(h.state_len);
        if h.dim == 0
            || expected_vec_len != Some(h.vec_len)
            || vec_end.is_none_or(|e| e > file_len)
            || state_end.is_none_or(|e| e > file_len)
            || !h.vec_offset.is_multiple_of(ALIGN)
        {
            return Err(Error::Corrupted(
                "header describes sections outside the file".into(),
            ));
        }
        Ok(h)
    }
}

fn pad_to(pos: u64) -> u64 {
    pos.div_ceil(ALIGN) * ALIGN
}

/// Write a complete snapshot to `w` (positioned at 0).
pub(crate) fn write_snapshot<W: Write + Seek>(
    w: &mut W,
    dim: usize,
    vectors: &VectorStore,
    state: &StateRef<'_>,
) -> Result<()> {
    let rows = vectors.len() as u64;
    let vec_offset = pad_to(HEADER_LEN as u64);
    w.seek(SeekFrom::Start(0))?;
    w.write_all(&[0u8; HEADER_LEN])?; // placeholder, rewritten at the end
    w.write_all(&vec![0u8; (vec_offset - HEADER_LEN as u64) as usize])?;

    let mut vec_hasher = crc32fast::Hasher::new();
    let mut buf: Vec<u8> = Vec::with_capacity(dim * 4 * 256);
    for i in 0..vectors.len() {
        for x in vectors.get(i as u32) {
            buf.extend_from_slice(&x.to_le_bytes());
        }
        if buf.len() >= dim * 4 * 255 {
            vec_hasher.update(&buf);
            w.write_all(&buf)?;
            buf.clear();
        }
    }
    vec_hasher.update(&buf);
    w.write_all(&buf)?;
    let vec_len = rows * dim as u64 * 4;

    let state_bytes =
        bincode::serialize(state).map_err(|e| Error::Corrupted(format!("encode failed: {e}")))?;
    let state_offset = vec_offset + vec_len;
    w.write_all(&state_bytes)?;

    let header = Header {
        dim: dim as u32,
        rows,
        vec_offset,
        vec_len,
        state_offset,
        state_len: state_bytes.len() as u64,
        vec_crc: vec_hasher.finalize(),
        state_crc: crc32fast::hash(&state_bytes),
    };
    w.seek(SeekFrom::Start(0))?;
    w.write_all(&header.encode())?;
    w.seek(SeekFrom::Start(state_offset + state_bytes.len() as u64))?;
    w.flush()?;
    Ok(())
}

/// Decode the state section, checking its checksum when asked.
pub(crate) fn decode_state(bytes: &[u8], header: &Header, verify: bool) -> Result<State> {
    if verify && crc32fast::hash(bytes) != header.state_crc {
        return Err(Error::Corrupted("state checksum mismatch".into()));
    }
    let state: State = bincode::deserialize(bytes)?;
    Ok(state)
}

/// Decode only the configuration, which is the first field of the state
/// section (bincode: u64 length + UTF-8 bytes), without touching the rest.
pub(crate) fn decode_config_json(state_prefix: &[u8]) -> Result<String> {
    let s: String = bincode::deserialize(state_prefix)?;
    Ok(s)
}

/// Copy a little-endian vector section into RAM, checking its checksum when asked.
pub(crate) fn decode_vectors(bytes: &[u8], header: &Header, verify: bool) -> Result<VectorStore> {
    if verify && crc32fast::hash(bytes) != header.vec_crc {
        return Err(Error::Corrupted("vector checksum mismatch".into()));
    }
    let data: Vec<f32> = bytes
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes(c.try_into().expect("4 bytes")))
        .collect();
    Ok(VectorStore::from_vec(header.dim as usize, data))
}

/// Parse a complete snapshot held in memory.
pub(crate) fn read_snapshot_bytes(
    bytes: &[u8],
    verify: bool,
) -> Result<(Header, VectorStore, State)> {
    let header = Header::decode(bytes, bytes.len() as u64)?;
    let vec_bytes =
        &bytes[header.vec_offset as usize..(header.vec_offset + header.vec_len) as usize];
    let state_bytes =
        &bytes[header.state_offset as usize..(header.state_offset + header.state_len) as usize];
    let state = decode_state(state_bytes, &header, verify)?;
    let vectors = decode_vectors(vec_bytes, &header, verify)?;
    Ok((header, vectors, state))
}
