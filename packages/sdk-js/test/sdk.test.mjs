import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Quanta, QuantaError, MemoryStorage, embedText } from "../dist/index.js";
import { FileStorage } from "../dist/node.js";
import { startServer } from "./harness.mjs";

const PRODUCTS = [
  { id: "p1", text: "Waterproof hiking boots with ankle support", metadata: { category: "shoes", price: 129, stock: true } },
  { id: "p2", text: "Lightweight trail running shoes", metadata: { category: "shoes", price: 89, stock: true } },
  { id: "p3", text: "Insulated winter jacket with hood", metadata: { category: "jackets", price: 199, stock: false } },
  { id: "p4", text: "Merino wool hiking socks", metadata: { category: "socks", price: 19, stock: true } },
  { id: "p5", text: "Rain jacket packable and waterproof", metadata: { category: "jackets", price: 99, stock: true } },
  { id: "p6", text: "Leather office shoes for men", metadata: { category: "shoes", price: 149, stock: true } },
];

let s;
let admin;
let app;
let dir;

before(async () => {
  s = await startServer();
  dir = await mkdtemp(join(tmpdir(), "quanta-search-device-"));
  admin = new Quanta({ apiKey: s.secret, baseUrl: s.baseUrl });
  app = new Quanta({ apiKey: s.publishable, baseUrl: s.baseUrl });
  await admin.createCollection({ name: "products", description: "Shop catalogue" });
  await admin.collection("products").upsert(PRODUCTS);
});

after(async () => {
  await s?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("me() reports project and key kind", async () => {
  const me = await app.me();
  assert.equal(me.project.name, "Shop");
  assert.equal(me.key.kind, "publishable");
  assert.equal((await admin.me()).key.kind, "secret");
});

test("backend: cloud search, filters, get, info", async () => {
  const products = admin.collection("products");
  const r = await products.search({ text: "waterproof boots for hiking", k: 3 });
  assert.equal(r.source, "cloud");
  assert.equal(r.results[0].id, "p1");
  assert.ok(r.results[0].score > 0 && r.results[0].score <= 1);
  const cheap = await products.search({ text: "shoes", k: 10, filter: { category: "shoes", price: { $lt: 100 } } });
  assert.deepEqual(cheap.results.map((h) => h.id), ["p2"]);
  const rec = await products.get("p3", { includeVector: true });
  assert.equal(rec.metadata.category, "jackets");
  assert.equal(rec.metadata.text, PRODUCTS[2].text);
  assert.equal(rec.vector.length, 256);
  assert.equal(await products.get("nope"), null);
  const info = await products.info();
  assert.equal(info.record_count, 6);
  assert.equal(info.embedding.kind, "hash");
});

test("publishable keys are read-only", async () => {
  await assert.rejects(
    app.collection("products").upsert([{ id: "x", text: "hello world" }]),
    (e) => e instanceof QuantaError && e.status === 403 && e.code === "forbidden",
  );
  await assert.rejects(app.createCollection({ name: "nope" }), (e) => e.status === 403);
});

test("device: sync, offline search matches the cloud, incremental changes, restart", async () => {
  const storage = new FileStorage(join(dir, "device-1"));
  const products = await app.sync("products", { storage, intervalMs: 0 });
  assert.equal(products.size, 6);
  assert.ok(products.offlineText, "built-in embedder works on the device");
  assert.equal(products.dimension, 256);

  for (const q of ["waterproof boots for hiking", "warm jacket", "socks", "running"]) {
    const local = await products.search({ text: q, k: 4 });
    const cloud = await app.collection("products").search({ text: q, k: 4 });
    assert.equal(local.source, "local");
    assert.deepEqual(local.results.map((h) => h.id), cloud.results.map((h) => h.id), q);
    for (let i = 0; i < local.results.length; i++) {
      assert.ok(Math.abs(local.results[i].score - cloud.results[i].score) < 1e-5);
    }
  }
  const filtered = await products.search({ text: "jacket", k: 5, filter: { stock: true } });
  assert.equal(filtered.results[0].id, "p5");
  assert.ok(filtered.results.every((h) => h.metadata.stock === true));
  assert.ok(!filtered.results.some((h) => h.id === "p3"), "out-of-stock jacket filtered out");
  assert.equal(products.get("p4").metadata.price, 19);

  // The shop changes its catalogue from the backend.
  const changes = [];
  products.on("change", (r) => changes.push(r));
  await admin.collection("products").upsert([
    { id: "p7", text: "Kids waterproof snow boots", metadata: { category: "shoes", price: 59, stock: true } },
    { id: "p2", text: "Lightweight trail running shoes", metadata: { category: "shoes", price: 79, stock: true } },
  ]);
  await admin.collection("products").delete(["p6"]);
  const report = await products.sync();
  assert.equal(report.kind, "changes");
  assert.equal(report.upserted, 2);
  assert.equal(report.deleted, 1);
  assert.equal(changes.length, 1);
  assert.equal(products.size, 6);
  assert.equal(products.get("p6"), null);
  assert.equal(products.get("p2").metadata.price, 79);
  assert.equal(products.seq, (await admin.collection("products").info()).seq);
  assert.equal((await products.sync()).kind, "unchanged");
  products.close();

  // App restarts with no network: the saved copy opens and searches offline.
  const offline = new Quanta({
    apiKey: s.publishable,
    baseUrl: s.baseUrl,
    maxRetries: 0,
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  const errors = [];
  const again = await offline.sync("products", { storage, intervalMs: 0 });
  again.on("error", (e) => errors.push(e));
  assert.equal(again.size, 6);
  const hits = await again.search({ text: "snow boots for kids", k: 1 });
  assert.equal(hits.results[0].id, "p7");
  await assert.rejects(again.sync(), (e) => e instanceof QuantaError && e.code === "network_error");
  assert.equal(errors.length, 1);
  again.close();
});

test("device: first launch offline fails clearly", async () => {
  const offline = new Quanta({
    apiKey: s.publishable,
    baseUrl: s.baseUrl,
    maxRetries: 0,
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    offline.sync("products", { storage: new MemoryStorage(), intervalMs: 0 }),
    (e) => e.code === "network_error" && e.retryable,
  );
});

test("device: collection rebuilt on the server triggers a full re-download", async () => {
  await admin.createCollection({ name: "faq" });
  await admin.collection("faq").upsert([
    { id: "q1", text: "How do I reset my password" },
    { id: "q2", text: "Where is my order" },
    { id: "q3", text: "How do refunds work" },
  ]);
  const storage = new MemoryStorage();
  const faq = await app.sync("faq", { storage, intervalMs: 0 });
  assert.equal(faq.size, 3);
  await admin.deleteCollection("faq");
  await admin.createCollection({ name: "faq" });
  await admin.collection("faq").upsert([{ id: "n1", text: "Shipping times and costs" }]);
  const r = await faq.sync();
  assert.equal(r.kind, "snapshot");
  assert.deepEqual(faq.ids(), ["n1"]);
  faq.close();
});

test("device: corrupt local copy is replaced from the server", async () => {
  const storage = new MemoryStorage();
  const first = await app.sync("products", { storage, intervalMs: 0 });
  first.close();
  const [key] = [...storage["map"].keys()];
  const saved = await storage.load(key);
  await storage.save(key, { bytes: new Uint8Array([1, 2, 3]), meta: saved.meta });
  const again = await app.sync("products", { storage, intervalMs: 0 });
  assert.equal(again.size, 6);
  again.close();
});

test("server-side model: device embeds queries through the API, caches them, explains offline", async () => {
  await admin.createCollection({ name: "articles", embedding: "semantic" });
  await admin.collection("articles").upsert([
    { id: "a1", text: "returns and refunds policy" },
    { id: "a2", text: "delivery and shipping times" },
    { id: "a3", text: "account password help" },
  ]);
  let online = true;
  const flaky = new Quanta({
    apiKey: s.publishable,
    baseUrl: s.baseUrl,
    maxRetries: 0,
    fetch: (url, init) => (online ? fetch(url, init) : Promise.reject(new TypeError("offline"))),
  });
  const articles = await flaky.sync("articles", { intervalMs: 0 });
  assert.equal(articles.offlineText, false);
  assert.equal(articles.embedding.model, "mock-embed");
  const before = s.mock.stats.requests;
  const r1 = await articles.search({ text: "shipping times", k: 1 });
  assert.equal(r1.results[0].id, "a2");
  await articles.search({ text: "shipping times", k: 1 });
  assert.equal(s.mock.stats.requests, before + 1, "query embedding cached");
  online = false;
  // Cached query still works offline; a new one explains why it cannot.
  assert.equal((await articles.search({ text: "shipping times", k: 1 })).results[0].id, "a2");
  await assert.rejects(articles.search({ text: "password", k: 1 }), (e) => e.code === "offline");
  // With an on-device embedder supplied by the app, text works offline.
  const { mockEmbedding } = await import("./harness.mjs");
  online = true;
  const withModel = await flaky.sync("articles", { intervalMs: 0, embed: mockEmbedding });
  online = false;
  assert.ok(withModel.offlineText);
  assert.equal((await withModel.search({ text: "password help", k: 1 })).results[0].id, "a3");
  articles.close();
  withModel.close();
});

test("bring your own vectors", async () => {
  await admin.createCollection({ name: "vecs", embedding: "none", dimension: 4, metric: "dot" });
  await admin.collection("vecs").upsert([
    { id: "x", vector: [1, 0, 0, 0] },
    { id: "y", vector: new Float32Array([0, 1, 0, 0]) },
  ]);
  const vecs = await app.sync("vecs", { intervalMs: 0 });
  const r = await vecs.search({ vector: [0.9, 0.1, 0, 0], k: 2 });
  assert.deepEqual(r.results.map((h) => h.id), ["x", "y"]);
  assert.ok(Math.abs(r.results[0].score - 0.9) < 1e-6);
  await assert.rejects(vecs.search({ text: "hello" }), (e) => e.code === "invalid_argument");
  await assert.rejects(vecs.search({ vector: [1, 2] }), /expects 4/);
  await assert.rejects(
    admin.collection("vecs").upsert([{ id: "bad", vector: [1, 2] }]),
    (e) => e.status === 400,
  );
  vecs.close();
});

test("stop words give empty results locally and in the cloud", async () => {
  const products = await app.sync("products", { intervalMs: 0 });
  assert.deepEqual((await products.search({ text: "the and of" })).results, []);
  assert.deepEqual((await app.collection("products").search({ text: "the and of" })).results, []);
  products.close();
});

test("embedText matches the server's built-in model", async () => {
  const [server] = await app.collection("products").embed(["trail running"]);
  const local = embedText("trail running", 256);
  assert.equal(server.length, 256);
  for (let i = 0; i < 256; i++) assert.ok(Math.abs(server[i] - local[i]) < 1e-6);
});

test("background sync picks up changes by itself", async () => {
  const products = await app.sync("products", { storage: new MemoryStorage(), intervalMs: 100 });
  const seen = new Promise((resolve) => products.on("change", resolve));
  await admin.collection("products").upsert([{ id: "p8", text: "Camping stove", metadata: { category: "gear" } }]);
  const r = await seen;
  assert.equal(r.kind, "changes");
  assert.ok(products.get("p8"));
  products.close();
});

test("paged catch-up applies every change", async () => {
  await admin.createCollection({ name: "big" });
  const device = await app.sync("big", { intervalMs: 0, pageSize: 7 });
  assert.equal(device.size, 0);
  const recs = Array.from({ length: 120 }, (_, i) => ({ id: `r${i}`, text: `item number ${i} colour ${["red", "blue", "green"][i % 3]}` }));
  await admin.collection("big").upsert(recs, { batchSize: 50 });
  await admin.collection("big").delete(["r0", "r1", "r2"]);
  const r = await device.sync();
  assert.equal(device.size, 117);
  assert.equal(r.kind, "changes");
  device.close();
});
