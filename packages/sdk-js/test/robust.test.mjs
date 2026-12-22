// Messy files, odd data and scale: things real spreadsheets and visitors do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Speller } from "../dist/spell.js";
import { Quanta, MemoryStorage, buildCollection, createManifest, decodeText, guessDisplay, parseCsv, parseJsonRows, validateManifest } from "../dist/index.js";

const run = promisify(execFile);
const BIN = new URL("../bin/quanta-build.mjs", import.meta.url).pathname;

async function open(built, tamper = (b) => b) {
  const fetch = async (url) => new Response(String(url).endsWith(".json") ? JSON.stringify(createManifest([built])) : tamper(built.bytes));
  return Quanta.static("https://host.example/search/", { fetch, maxRetries: 0 }).sync(built.name, { storage: new MemoryStorage(), intervalMs: 0 });
}
const gunzip = async (b) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

test("CSV: repeated headers, spaced quotes, quoted delimiters, codes, Excel's sep line", () => {
  assert.deepEqual(parseCsv("name,name\na,b"), [{ name: "a", name_2: "b" }]);
  assert.deepEqual(parseCsv('a,b\n1, "x, y"'), [{ a: 1, b: "x, y" }]);
  assert.deepEqual(parseCsv('"a,b";c\n1;2'), [{ "a,b": 1, c: 2 }]);
  assert.deepEqual(parseCsv("sep=;\r\na;b\r\n1;2"), [{ a: 1, b: 2 }]);
  // One code with a leading zero, + or 16 digits keeps the whole column as text.
  assert.deepEqual(parseCsv("zip,phone,ean,n\n94107,555,5901234123457,1.5\n00501,+9112,1234567890123456,2"), [
    { zip: "94107", phone: "555", ean: "5901234123457", n: 1.5 },
    { zip: "00501", phone: "+9112", ean: "1234567890123456", n: 2 },
  ]);
});

test("file encodings: UTF-8, UTF-16, Windows-1252; spreadsheets are explained", () => {
  const text = "name\nCafé Zürich";
  assert.equal(decodeText(new TextEncoder().encode(text)), text);
  assert.equal(decodeText(Buffer.from(text, "latin1")), text);
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])), text);
  assert.throws(() => decodeText(Buffer.from("PK\x03\x04rest")), /save it as CSV/);
});

test("build: odd rows never lose good ones", async () => {
  const rows = [{ t: "no id yet" }, { id: 1, t: "alpha" }, { id: "", t: "gamma" }, { id: 2, t: "!!! ???" }, { id: 1, t: "again" }, null, "text", { id: 3, t: "" }];
  const b = await buildCollection("x", rows);
  assert.equal(b.entry.records, 3);
  assert.deepEqual(b.skipped.map((s) => [s.index, s.reason]), [
    [3, "no searchable words"],
    [4, 'duplicate id "1"'],
    [5, "not an object"],
    [6, "not an object"],
    [7, "no text to search"],
  ]);
  await assert.rejects(buildCollection("x", parseJsonRows('["a","b"]')), /no rows had text/);
});

test("bundle: gzip by default, plain on request, unpacked on the way is fine, damage is caught", async () => {
  const rows = [{ id: 1, t: "waterproof boots" }, { id: 2, t: "camp mug" }];
  const gz = await buildCollection("x", rows);
  const plain = await buildCollection("x", rows, { compression: false });
  assert.deepEqual([gz.bytes[0], gz.bytes[1]], [0x1f, 0x8b]);
  assert.equal(gz.entry.bytes, gz.bytes.length);
  assert.ok(gz.bytes.length < plain.bytes.length / 2);
  assert.equal(gz.entry.version, plain.entry.version, "same content, same version");
  const unpacked = await gunzip(gz.bytes);
  for (const [b, tamper] of [[gz], [plain], [gz, () => unpacked]]) {
    const c = await open(b, tamper);
    assert.equal((await c.search({ text: "boots", k: 1 })).results[0].id, "1");
    c.close();
  }
  await assert.rejects(open(gz, (x) => x.slice(0, x.length - 40)), (e) => e.code === "corrupt_snapshot");
  await assert.rejects(open(gz, () => new Uint8Array()), (e) => e.code === "corrupt_snapshot");
});

test("manifest: files stay on the bundle's host; built-in names are not collections", async () => {
  const m = (file) => ({ format: "quanta-static/1", collections: { x: { file, version: "1" } } });
  for (const bad of ["https://evil.example/x", "\thttps://evil.example/x", "ht\ntps://evil.example/x", "//evil.example/x", "\\\\evil.example\\x", "/\t/evil.example/x", "data:,x"]) {
    assert.throws(() => validateManifest(m(bad)), /relative path/, JSON.stringify(bad));
  }
  assert.ok(validateManifest(m("x.0a1b2c3d.qdb")));
  const b = await buildCollection("x", [{ t: "a word" }]);
  const q = Quanta.static("https://h.example/", { fetch: async () => new Response(JSON.stringify(createManifest([b]))), maxRetries: 0 });
  await assert.rejects(q.sync("constructor", { storage: new MemoryStorage(), intervalMs: 0 }), (e) => e.code === "not_found");
});

test("build: notes when the searched text is not shown with the results", async () => {
  const rows = [{ id: 1, t: "Café crème", tags: ["hot", "drink"], secret: "arabica" }];
  const hidden = async (o) => (await buildCollection("x", rows, o)).entry.display.text_hidden ?? false;
  assert.equal(await hidden({}), false);
  assert.equal(await hidden({ text: (r) => `${r.t}. ${r.tags}` }), false);
  assert.equal(await hidden({ text: ["t", "secret"], metadata: ["t"] }), true);
  assert.equal(await hidden({ text: (r) => `${r.t} espresso` }), true);
});

test("display guesses use whole words", () => {
  assert.deepEqual(guessDisplay(["context", "product_name", "bodyText", "category"]), { title: "product_name", body: "bodyText", subtitle: "category" });
});

test("thousands of records: quick to build, small to download, and the best matches are never missed", async () => {
  const src = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const words = [...new Set(src.toLowerCase().match(/[a-z]{3,}/g))];
  let s = 1;
  const rnd = () => ((s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9), ((s ^ (s >>> 13)) >>> 0) / 2 ** 32);
  const text = (n) => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]).join(" ");
  const rows = Array.from({ length: 6000 }, (_, i) => ({ id: i, t: text(25) }));
  let ticks = 0;
  const started = performance.now();
  const b = await buildCollection("big", rows, { onProgress: () => ticks++ });
  const took = performance.now() - started;
  assert.ok(took < 40_000, `built in ${Math.round(took)} ms`);
  assert.ok(ticks > 10, "reports progress and lets the page breathe");
  assert.ok(b.bytes.length < rows.length * 1400, `${b.bytes.length} bytes`);
  const c = await open(b);
  for (let i = 0; i < 30; i++) {
    const q = rows[i * 37].t.split(" ").slice(3, 6).join(" ");
    const [a, e] = [await c.search({ text: q }), await c.search({ text: q, exact: true })];
    assert.deepEqual(a.results.map((r) => r.distance), e.results.map((r) => r.distance));
  }
  assert.equal((await c.search({ text: "sync", exact: false })).results.length, 10, "the index is still available");
  c.close();
});

test("CLI: legacy encoding, currency, unknown columns and bad options", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quanta-cli-"));
  try {
    const csv = join(dir, "_menü.csv");
    await writeFile(csv, Buffer.from("name;price\nCafé crème;3.5\nThé;2\n", "latin1"));
    const { stdout } = await run(process.execPath, [BIN, csv, "--out", join(dir, "o"), "--currency", "eur"]);
    assert.match(stdout, /2 records/);
    const m = JSON.parse(await readFile(join(dir, "o/quanta.json"), "utf8"));
    const [name] = Object.keys(m.collections);
    assert.match(name, /^men/);
    assert.deepEqual(m.collections[name].display, { title: "name", badge: "price", currency: "EUR" });
    await assert.rejects(run(process.execPath, [BIN, csv, "--text", "nope"]), (e) => /no column named "nope"/.test(e.stderr));
    await assert.rejects(run(process.execPath, [BIN, csv, "--currency", "euros"]), (e) => /three-letter/.test(e.stderr));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spelling: typos and accents use the data's own words; known, partial and unknown words are left alone", () => {
  const s = new Speller();
  for (const t of ["Trailblazer Hiking Boots, waterproof", "Packable jacket and gloves", "Bike helmet, polarized sunglasses", "Yoga mat", "Sleeping bag", "Water bottle", "headlamp", "un été à Paris"]) s.add(t);
  const fix = (q) => s.correct(q, new Set(["for", "the"]));
  for (const [q, want] of [["jackt", "jacket"], ["jaket", "jacket"], ["hikng boots", "hiking boots"], ["waterprof jacket", "waterproof jacket"], ["sunglases", "sunglasses"], ["helmett", "helmet"], ["yoga matt", "yoga mat"], ["bottel", "bottle"], ["headlmp", "headlamp"], ["ete", "été"]]) {
    assert.equal(fix(q), want);
  }
  for (const q of ["wate", "hikes", "hike for the boots", "tax return", "pizza", "पासवर्ड", "重置密码", "GPS-3000", ""]) assert.equal(fix(q), q);
});

test("the widget module can be imported where there is no DOM (server rendering)", async () => {
  await import("../dist/element.js");
});

test("version: install links in the README match the package", async () => {
  const { version, name } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const f of ["../README.md", "../../../README.md", "../../../apps/console/src/snippets.ts", "../bin/quanta-build.mjs"]) {
    const text = await readFile(new URL(f, import.meta.url), "utf8");
    for (const [, v] of text.matchAll(/quanta-search-([\d.]+)\.tgz/g)) assert.equal(v, version, `${f} links to ${name} ${v}`);
    assert.doesNotMatch(text, /quanta-sdk/, `${f}: quanta-sdk on npm is somebody else's package`);
  }
});
