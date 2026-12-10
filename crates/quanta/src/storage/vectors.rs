//! Full-precision vector storage.
//!
//! Rows loaded from a database file can stay on disk, memory-mapped, so the
//! operating system pages them in only when re-ranking touches them. Rows added
//! since the last snapshot live in RAM until the next checkpoint.

#[cfg(feature = "mmap")]
use crate::error::{Error, Result};

#[cfg(feature = "mmap")]
struct Mapped {
    map: memmap2::Mmap,
    offset: usize,
}

/// Row-major `f32` vectors, partly memory-mapped, partly in RAM.
pub struct VectorStore {
    dim: usize,
    #[cfg(feature = "mmap")]
    mapped: Option<Mapped>,
    mapped_rows: usize,
    mem: Vec<f32>,
}

impl VectorStore {
    /// Empty in-memory store.
    pub fn new(dim: usize) -> Self {
        Self {
            dim,
            #[cfg(feature = "mmap")]
            mapped: None,
            mapped_rows: 0,
            mem: Vec::new(),
        }
    }

    /// In-memory store from row-major data.
    pub fn from_vec(dim: usize, data: Vec<f32>) -> Self {
        debug_assert_eq!(data.len() % dim, 0);
        Self {
            mem: data,
            ..Self::new(dim)
        }
    }

    /// Store whose first `rows` rows live in `map` at byte `offset`.
    #[cfg(feature = "mmap")]
    pub fn from_mmap(dim: usize, map: memmap2::Mmap, offset: usize, rows: usize) -> Result<Self> {
        let bytes = rows
            .checked_mul(dim)
            .and_then(|x| x.checked_mul(4))
            .ok_or_else(|| Error::Corrupted("vector section size overflows".into()))?;
        if offset.checked_add(bytes).is_none_or(|end| end > map.len()) {
            return Err(Error::Corrupted(
                "vector section extends past end of file".into(),
            ));
        }
        if !(map.as_ptr() as usize + offset).is_multiple_of(std::mem::align_of::<f32>()) {
            return Err(Error::Corrupted("vector section is not aligned".into()));
        }
        if cfg!(target_endian = "big") {
            return Err(Error::Unsupported(
                "memory-mapping requires a little-endian CPU".into(),
            ));
        }
        Ok(Self {
            dim,
            mapped: Some(Mapped { map, offset }),
            mapped_rows: rows,
            mem: Vec::new(),
        })
    }

    /// Number of rows.
    #[inline]
    pub fn len(&self) -> usize {
        self.mapped_rows + self.mem.len() / self.dim
    }

    /// `true` when there are no rows.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Row `i`. Panics if out of range.
    #[inline]
    pub fn get(&self, i: u32) -> &[f32] {
        let i = i as usize;
        if i < self.mapped_rows {
            #[cfg(feature = "mmap")]
            if let Some(m) = &self.mapped {
                // SAFETY: bounds and alignment were checked in `from_mmap`, the
                // map lives as long as `self`, and the file is little-endian f32.
                return unsafe {
                    let base = m.map.as_ptr().add(m.offset) as *const f32;
                    std::slice::from_raw_parts(base.add(i * self.dim), self.dim)
                };
            }
            unreachable!("mapped rows without a map");
        }
        let start = (i - self.mapped_rows) * self.dim;
        &self.mem[start..start + self.dim]
    }

    /// Append a row (must have `dim` elements).
    pub fn push(&mut self, v: &[f32]) {
        debug_assert_eq!(v.len(), self.dim);
        self.mem.extend_from_slice(v);
    }

    /// `true` when some rows are memory-mapped.
    pub fn is_mapped(&self) -> bool {
        self.mapped_rows > 0
    }

    /// Bytes held in RAM.
    pub fn ram_bytes(&self) -> usize {
        self.mem.capacity() * 4
    }

    /// Bytes served from the memory map (resident only when touched).
    pub fn mapped_bytes(&self) -> usize {
        self.mapped_rows * self.dim * 4
    }
}
