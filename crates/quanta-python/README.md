# quanta (Python)

Python bindings for [Quanta](https://github.com/vijendramane/Quanta), a tiny embedded vector
database for edge devices. See the main repository's README and `docs/GUIDE.md`.

```python
import numpy as np, quanta

with quanta.Database("vectors.qdb", dim=384) as db:
    db.upsert("doc-1", np.random.rand(384).astype("float32"), {"lang": "en"})
    hits = db.search(np.random.rand(384), k=5, filter={"lang": "en"})
```
