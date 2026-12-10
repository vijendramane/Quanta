"""Quanta: a tiny embedded vector database for edge devices.

>>> import numpy as np, quanta
>>> db = quanta.Database(dim=3)                      # in memory; pass a path to persist
>>> db.upsert("a", np.array([1, 0, 0], np.float32), {"kind": "x"})
>>> db.search([1, 0, 0], k=1)[0].id
'a'
"""

from ._quanta import (
    CorruptedError,
    Database,
    DuplicateIdError,
    LockedError,
    QuantaError,
    SearchResult,
    __version__,
    embed_text,
    simd_kernel,
)

__all__ = [
    "Database",
    "SearchResult",
    "embed_text",
    "simd_kernel",
    "QuantaError",
    "CorruptedError",
    "LockedError",
    "DuplicateIdError",
    "__version__",
]
