// Serverless mode: build a bundle, host it as plain files, sync and search with no Quanta server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  Quanta,
  QuantaError,
  MemoryStorage,
  buildCollection,
  createManifest,
  parseCsv,
  parseJsonRows,
  resolveManifestUrl,
  guessDisplay,
} from "../dist/index.js";
import { writeStaticBundle } from "../dist/node.js";

const PRODUCTS = [
  { id: "boots", name: "Trail boots", description: "Waterproof leather hiking boots with grippy soles", category: "shoes", price: 129, in_stock: true },
  { id: "jacket", name: "Storm jacket", description: "Light rain shell that keeps you dry", category: "clothing", price: 89, in_stock: false },
  { id: "mug", name: "Camp mug", description: "Enamel cup for coffee by the fire", category: "kitchen", price: 12, in_stock: true },
  { id: "socks", name: "Wool socks", description: "Warm merino socks for cold hikes", category: "clothing", price: 18, in_stock: true },
  { id: "tent", name: "Two-person tent", description: "Lightweight shelter for camping trips", category: "camping", price: 240, in_stock: true },
];

/** In-memory static host: path -> bytes. Counts requests per path. */
function host(files) {
  const hits = {};
  let offline = false;
  const fetch = async (url, init) => {
    if (offline) throw new TypeError("Failed to fetch");
    const u = new URL(String(url));
    hits[u.pathname] = (hits[u.pathname] ?? 0) + 1;
    if (u.pathname.endsWith("quanta.json")) assert.equal(init?.cache, "no-cache", "manifest must be revalidated");
    const body = files[u.pathname];
    if (body === undefined) return new Response("not found", { status: 404, statusText: "Not Found" });
    return new Response(body, { status: 200 });
  };
  return {
    fetch,
    hits,
    files,
    setOffline: (v) => (offline = v),
  };
}

async function publish(files, built, prefix = "/search/") {
  for (const b of built) files[prefix + b.file] = b.bytes;
  files[prefix + "quanta.json"] = JSON.stringify(createManifest(built));
}

test("CSV parser: quotes, escaped quotes, newlines, delimiters, BOM, types", () => {
  const rows = parseCsv('\ufeffid,name,note,price,ok\n1,"Boots, trail","say ""hi""\nthere",12.5,TRUE\r\n2,Mug,,3,false\n\n');
  assert.deepEqual(rows, [
    { id: 1, name: "Boots, trail", note: 'say "hi"\nthere', price: 12.5, ok: true },
    { id: 2, name: "Mug", note: "", price: 3, ok: false },
  ]);
  assert.deepEqual(parseCsv("a;b\n1;x"), [{ a: 1, b: "x" }]);
  assert.deepEqual(parseCsv("a\tb\n007\ty"), [{ a: "007", b: "y" }], "leading zeros stay text");
  assert.deepEqual(parseCsv("a,b\n1", { convert: false }), [{ a: "1", b: "" }]);
});

test("JSON parser: arrays, wrapped arrays, NDJSON", () => {
  assert.deepEqual(parseJsonRows('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(parseJsonRows('{"products":[{"a":1}],"total":1}'), [{ a: 1 }]);
  assert.deepEqual(parseJsonRows('{"a":1}\n{"a":2}\n'), [{ a: 1 }, { a: 2 }]);
  assert.throws(() => parseJsonRows("{nope"), /not valid JSON/);
});

test("manifest URL resolution and display guessing", () => {
  assert.equal(resolveManifestUrl("https://x.io/search"), "https://x.io/search/quanta.json");
  assert.equal(resolveManifestUrl("https://x.io/search/"), "https://x.io/search/quanta.json");
  assert.equal(resolveManifestUrl("https://x.io/a/b.json"), "https://x.io/a/b.json");
  assert.throws(() => resolveManifestUrl("ftp://x.io/"), /http/);
  assert.deepEqual(guessDisplay(["sku", "Product Name", "Description", "Price", "image_url"]), {
    title: "Product Name",
    body: "Description",
    image: "image_url",
    badge: "Price",
  });
  assert.equal(guessDisplay(["title", "page_url", "thumbnail"]).url, "page_url");
});

test("build: deterministic, skips bad rows, records fields and display", async () => {
  const rows = [...PRODUCTS, { id: "boots", name: "dupe", description: "x" }, { id: "empty", price: 1 }, null];
  const a = await buildCollection("products", rows, { text: ["name", "description"] });
  const b = await buildCollection("products", rows, { text: ["name", "description"] });
  assert.equal(a.entry.version, b.entry.version, "same input, same version");
  assert.equal(a.entry.records, 5);
  assert.deepEqual(
    a.skipped.map((s) => s.reason),
    ['duplicate id "boots"', "no text to search", "not an object"],
  );
  assert.equal(a.entry.embedding.on_device, true);
  assert.equal(a.entry.embedding.model, "quanta-hash-v1-512");
  assert.equal(a.entry.fields.price, "number");
  assert.equal(a.entry.display.title, "name");
  assert.match(a.file, /^products\.[0-9a-f]{8}\.qdb$/);
  assert.equal(a.entry.sha256.length, 64);
  const c = await buildCollection("products", PRODUCTS.slice(0, 4), { text: ["name", "description"] });
  assert.notEqual(c.entry.version, a.entry.version, "different data, different version");
  await assert.rejects(buildCollection("bad name!", PRODUCTS), /collection name/);
  await assert.rejects(buildCollection("x", [{ price: 1 }]), /no rows had text/);
});

test("static: sync with no server or key, search offline, update only when the version changes", async () => {
  const h = host({});
  const v1 = await buildCollection("products", PRODUCTS, { text: ["name", "description"] });
  await publish(h.files, [v1]);
  const storage = new MemoryStorage();
  const quanta = Quanta.static("https://cdn.test/search/", { fetch: h.fetch });
  assert.equal(quanta.manifestUrl, "https://cdn.test/search/quanta.json");
  assert.deepEqual((await quanta.listCollections()).map((c) => c.name), ["products"]);

  const products = await quanta.sync("products", { storage, intervalMs: 0 });
  assert.equal(products.isStatic, true);
  assert.equal(products.size, 5);
  assert.equal(products.offlineText, true);
  assert.equal(products.version, v1.entry.version);

  let { results, source } = await products.search({ text: "waterproof hiking boots", k: 3 });
  assert.equal(source, "local");
  assert.equal(results[0].id, "boots");
  assert.equal(results[0].metadata.price, 129);
  ({ results } = await products.search({ text: "warm clothes", k: 5, filter: { category: "clothing", in_stock: true } }));
  assert.deepEqual(results.map((r) => r.id), ["socks"]);

  // Same version: only the manifest is fetched again.
  const before = h.hits[`/search/${v1.file}`];
  assert.equal((await products.sync()).kind, "unchanged");
  assert.equal(h.hits[`/search/${v1.file}`], before);

  // Publish a new version: the device downloads it once.
  const v2 = await buildCollection("products", [...PRODUCTS, { id: "lamp", name: "Head lamp", description: "Bright LED torch for night hikes", category: "camping", price: 35 }], { text: ["name", "description"] });
  await publish(h.files, [v2]);
  const changes = [];
  products.on("change", (r) => changes.push(r.kind));
  const r = await products.sync();
  assert.equal(r.kind, "snapshot");
  assert.deepEqual(changes, ["snapshot"]);
  assert.equal(products.size, 6);
  assert.equal((await products.search({ text: "LED torch", k: 1 })).results[0].id, "lamp");
  products.close();

  // Next launch, offline: opens instantly from the saved copy and still searches.
  h.setOffline(true);
  const errors = [];
  const again = await quanta.sync("products", { storage, intervalMs: 0 });
  again.on("error", (e) => errors.push(e.code));
  assert.equal(again.size, 6);
  assert.equal(again.display.title, "name", "display hints saved for offline use");
  assert.equal((await again.search({ text: "enamel coffee cup", k: 1 })).results[0].id, "mug");
  await assert.rejects(again.sync(), (e) => e instanceof QuantaError && e.code === "network_error");
  assert.ok(errors.includes("network_error"));
  again.close();
});

test("static: first launch offline, missing collection, corrupt file all fail clearly", async () => {
  const h = host({});
  const built = await buildCollection("products", PRODUCTS);
  await publish(h.files, [built]);
  const opts = { storage: new MemoryStorage(), intervalMs: 0 };
  const quanta = Quanta.static("https://cdn.test/search", { fetch: h.fetch, maxRetries: 0 });

  await assert.rejects(quanta.sync("nope", opts), (e) => e.code === "not_found" && /it has: products/.test(e.message));

  h.files[`/search/${built.file}`] = built.bytes.slice(0, 100);
  await assert.rejects(quanta.sync("products", opts), (e) => e.code === "corrupt_snapshot");

  h.files["/search/quanta.json"] = JSON.stringify({ format: "other" });
  await assert.rejects(quanta.sync("products", opts), (e) => e.code === "invalid_manifest");

  h.setOffline(true);
  await assert.rejects(quanta.sync("products", opts), (e) => e.code === "network_error");
});

test("static: retries 5xx, gives up on 404", async () => {
  const built = await buildCollection("products", PRODUCTS);
  const files = {};
  await publish(files, [built]);
  let calls = 0;
  const fetch = async (url) => {
    calls++;
    if (calls === 1) return new Response("busy", { status: 503 });
    const body = files[new URL(url).pathname];
    return body ? new Response(body) : new Response("", { status: 404 });
  };
  const c = await Quanta.static("https://cdn.test/search/", { fetch }).sync("products", { storage: new MemoryStorage(), intervalMs: 0 });
  assert.equal(c.size, 5);
  assert.equal(calls, 3);
  await assert.rejects(
    Quanta.static("https://cdn.test/other/", { fetch }).sync("products", { storage: new MemoryStorage(), intervalMs: 0 }),
    (e) => e.code === "not_found" && e.status === 404,
  );
});

test("writeStaticBundle + CLI: real files over real HTTP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quanta-static-"));
  try {
    const out = join(dir, "site", "search");
    const csv = join(dir, "faq.csv");
    await writeFile(csv, 'question,answer\nHow do I reset my password?,"Open Settings, then Security, then Reset."\nWhere is my order?,Track it from the Orders page.\n');
    const run = promisify(execFile);
    const bin = new URL("../bin/quanta-build.mjs", import.meta.url).pathname;
    const { stdout } = await run(process.execPath, [bin, csv, "--out", out]);
    assert.match(stdout, /faq: 2 records/);

    // A second collection joins the same manifest; rebuilding replaces the old file.
    await writeStaticBundle(out, [await buildCollection("products", PRODUCTS)]);
    await writeStaticBundle(out, [await buildCollection("products", PRODUCTS.slice(0, 3))]);
    const manifest = JSON.parse(await readFile(join(out, "quanta.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest.collections).sort(), ["faq", "products"]);
    const qdb = (await readdir(out)).filter((f) => f.endsWith(".qdb")).sort();
    assert.deepEqual(qdb, [manifest.collections.faq.file, manifest.collections.products.file].sort());

    const server = createServer(async (req, res) => {
      try {
        res.end(await readFile(join(dir, "site", decodeURIComponent(new URL(req.url, "http://x").pathname))));
      } catch {
        res.writeHead(404).end();
      }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${server.address().port}/search/`;
      const faq = await Quanta.static(url).sync("faq", { storage: new MemoryStorage(), intervalMs: 0 });
      const { results } = await faq.search({ text: "forgot password", k: 1 });
      assert.equal(results[0].metadata.question, "How do I reset my password?");
      const products = await Quanta.static(url).sync("products", { storage: new MemoryStorage(), intervalMs: 0 });
      assert.equal(products.size, 3);
    } finally {
      server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
