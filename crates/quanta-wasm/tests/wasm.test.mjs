// Tests for the WebAssembly build, run with Node's built-in test runner:
//   ./scripts/build-wasm.sh && node --test crates/quanta-wasm/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const require = createRequire(import.meta.url);
const { Quanta, embedText, simdKernel, version } = require(path.join(root, "target/pkg-node/quanta_wasm.js"));

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomVectors(n, dim, seed) {
  const r = rng(seed);
  const out = new Float32Array(n * dim);
  for (let i = 0; i < out.length; i++) out[i] = r() * 2 - 1;
  return out;
}

test("module metadata", () => {
  assert.equal(simdKernel(), "wasm-simd128");
  assert.match(version(), /^\d+\.\d+\.\d+$/);
});

test("crud and search", () => {
  const db = new Quanta({ dim: 3, metric: "l2" });
  db.upsert("a", new Float32Array([1, 0, 0]), { kind: "x", n: 1 });
  db.upsert("b", new Float32Array([0, 1, 0]), { kind: "y" });
  db.insert("c", new Float32Array([0.9, 0.1, 0]), null);
  assert.equal(db.size, 3);
  assert.equal(db.dim, 3);
  assert.throws(() => db.insert("a", new Float32Array([0, 0, 1])), /already exists/);

  const hits = db.search(new Float32Array([1, 0, 0]), 2);
  assert.deepEqual(hits.map((h) => h.id), ["a", "c"]);
  assert.equal(hits[0].distance, 0);
  assert.deepEqual(hits[0].metadata, { kind: "x", n: 1 });

  const filtered = db.search(new Float32Array([1, 0, 0]), 5, { filter: { kind: "y" } });
  assert.deepEqual(filtered.map((h) => h.id), ["b"]);

  assert.deepEqual(db.get("b"), { id: "b", vector: [0, 1, 0], metadata: { kind: "y" } });
  assert.equal(db.get("zzz"), undefined);
  assert.equal(db.delete("a"), true);
  assert.equal(db.delete("a"), false);
  assert.deepEqual(db.ids(), ["b", "c"]);
});

test("validation errors surface as exceptions", () => {
  assert.throws(() => new Quanta({ dim: 0 }), /dim/);
  assert.throws(() => new Quanta({ dim: 4, nonsense: true }), /invalid configuration/);
  const db = new Quanta({ dim: 2 });
  assert.throws(() => db.upsert("x", new Float32Array([1, 2, 3])), /expected 2 dimensions/);
  assert.throws(() => db.upsert("x", new Float32Array([0, 0])), /all-zero/);
  assert.throws(() => db.upsert("x", new Float32Array([1, 0]), [1, 2]), /metadata/);
  assert.throws(() => db.search(new Float32Array([1, 0]), 3, { filter: { a: { $regex: "x" } } }), /unknown operator/);
  assert.throws(() => db.search(new Float32Array([1, 0]), 3, { efSearch: 3 }), /invalid search options/);
});

test("batch insert, PQ training and recall", () => {
  const dim = 32, n = 4000;
  assert.throws(() => new Quanta({ dim, pq: { trainAfter: 10 } }), /unknown field `trainAfter`/);
  const db = new Quanta({ dim, metric: "cosine", pq: { train_after: 1000 }, search: { exact_threshold: 100 } });
  const data = randomVectors(n, dim, 1);
  const ids = Array.from({ length: n }, (_, i) => `v${i}`);
  const metas = ids.map((_, i) => ({ group: i % 10 }));
  db.upsertBatch(ids, data, metas);
  assert.equal(db.size, n);
  const st = db.stats();
  assert.equal(st.pq_trained, true);
  assert.equal(st.simd, "wasm-simd128");

  let hits = 0;
  const queries = randomVectors(50, dim, 2);
  for (let q = 0; q < 50; q++) {
    const query = queries.subarray(q * dim, (q + 1) * dim);
    const truth = db.search(query, 10, { exact: true }).map((h) => h.id);
    const got = db.search(query, 10, { ef: 200 }).map((h) => h.id);
    hits += got.filter((id) => truth.includes(id)).length;
  }
  const recall = hits / 500;
  assert.ok(recall > 0.9, `recall ${recall}`);

  const g = db.search(queries.subarray(0, dim), 10, { filter: { group: 3 }, includeMetadata: true });
  assert.equal(g.length, 10);
  assert.ok(g.every((h) => h.metadata.group === 3));
});

test("toBytes / fromBytes round trip", () => {
  const db = new Quanta({ dim: 8 });
  const data = randomVectors(100, 8, 3);
  for (let i = 0; i < 100; i++) db.upsert(`k${i}`, data.subarray(i * 8, i * 8 + 8), { i });
  const bytes = db.toBytes();
  assert.ok(bytes instanceof Uint8Array);
  const db2 = Quanta.fromBytes(bytes);
  assert.equal(db2.size, 100);
  const q = data.subarray(0, 8);
  assert.deepEqual(db2.search(q, 5), db.search(q, 5));
  bytes[bytes.length >> 1] ^= 0xff;
  assert.throws(() => Quanta.fromBytes(bytes), /corrupted|checksum/);
});

test("text embedder", () => {
  const a = embedText("vector database for edge devices", 256);
  assert.equal(a.length, 256);
  const norm = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-5);
  assert.throws(() => embedText("x", 0), /positive/);
});

const nativeFile = process.env.QUANTA_NATIVE_FILE;
test("opens a database file written by the native library", { skip: !nativeFile || !existsSync(nativeFile) }, () => {
  const db = Quanta.fromBytes(readFileSync(nativeFile));
  assert.ok(db.size > 0);
});
