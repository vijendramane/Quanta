// Runs the SDK inside Chromium: WASM loading, IndexedDB persistence, offline reopen.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Quanta } from "../dist/index.js";
import { startServer } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const PKG = new URL("..", import.meta.url).pathname;
const TYPES = { ".js": "text/javascript", ".wasm": "application/wasm", ".html": "text/html", ".map": "application/json" };
let s;
let web;
let webUrl;

before(async () => {
  if (!chromium) return;
  s = await startServer();
  const admin = new Quanta({ apiKey: s.secret, baseUrl: s.baseUrl });
  await admin.createCollection({ name: "products" });
  await admin.collection("products").upsert([
    { id: "boots", text: "waterproof hiking boots", metadata: { price: 120 } },
    { id: "jacket", text: "warm winter jacket", metadata: { price: 200 } },
    { id: "socks", text: "wool socks", metadata: { price: 15 } },
  ]);
  web = createServer(async (req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/") {
      res.setHeader("content-type", "text/html");
      return res.end("<!doctype html><title>t</title>");
    }
    const file = normalize(join(PKG, path));
    if (!file.startsWith(PKG)) return res.writeHead(403).end();
    try {
      const body = await readFile(file);
      res.setHeader("content-type", TYPES[extname(file)] ?? "application/octet-stream");
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  webUrl = `http://127.0.0.1:${web.address().port}`;
});

after(async () => {
  await s?.stop();
  web?.close();
});

test("browser: sync into IndexedDB, search, reopen offline", { skip: !chromium && "playwright not installed" }, async () => {
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(webUrl + "/");
    const args = { baseUrl: s.baseUrl, apiKey: s.publishable };
    const first = await page.evaluate(async ({ baseUrl, apiKey }) => {
      const { Quanta } = await import("/dist/index.js");
      const quanta = new Quanta({ apiKey, baseUrl });
      const products = await quanta.sync("products", { intervalMs: 0 });
      const r = await products.search({ text: "boots for hiking", k: 2 });
      return { size: products.size, top: r.results[0].id, source: r.source, offlineText: products.offlineText };
    }, args);
    assert.deepEqual(first, { size: 3, top: "boots", source: "local", offlineText: true });

    // Secret keys are refused in the browser before any request is made.
    const refused = await page.evaluate(async ({ baseUrl, secret }) => {
      const { Quanta } = await import("/dist/index.js");
      try {
        new Quanta({ apiKey: secret, baseUrl });
        return "accepted";
      } catch (e) {
        return e.code;
      }
    }, { baseUrl: s.baseUrl, secret: s.secret });
    assert.equal(refused, "invalid_argument");

    // Reload with the network cut off from the API: data comes from IndexedDB.
    await ctx.route(s.baseUrl + "/**", (route) => route.abort("internetdisconnected"));
    await page.reload();
    const offline = await page.evaluate(async ({ baseUrl, apiKey }) => {
      const { Quanta } = await import("/dist/index.js");
      const quanta = new Quanta({ apiKey, baseUrl, maxRetries: 0 });
      const products = await quanta.sync("products", { intervalMs: 0 });
      const r = await products.search({ text: "socks", k: 1, filter: { price: { $lt: 50 } } });
      let syncError = null;
      try {
        await products.sync();
      } catch (e) {
        syncError = e.code;
      }
      return { size: products.size, top: r.results[0].id, syncError };
    }, args);
    assert.deepEqual(offline, { size: 3, top: "socks", syncError: "network_error" });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("browser: static bundle (no server), IndexedDB, reopen offline", { skip: !chromium && "playwright not installed" }, async () => {
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(webUrl + "/");
    // Build in the browser, keep the files in a Map, and serve them through a fake fetch.
    const run = () =>
      page.evaluate(async () => {
        const { Quanta, buildCollection, createManifest } = await import("/dist/index.js");
        const rows = [
          { id: "boots", name: "Trail boots", description: "waterproof hiking boots" },
          { id: "mug", name: "Camp mug", description: "enamel cup for coffee" },
        ];
        let online = !!globalThis.__bundle;
        if (!globalThis.__bundle) {
          const built = await buildCollection("products", rows);
          globalThis.__bundle = { m: JSON.stringify(createManifest([built])), file: built.file, bytes: built.bytes };
          online = true;
        }
        const b = globalThis.__bundle;
        const fetch = async (url) => {
          if (globalThis.__offline) throw new TypeError("Failed to fetch");
          return String(url).endsWith("quanta.json") ? new Response(b.m) : new Response(b.bytes);
        };
        const products = await Quanta.static("https://cdn.example/search/", { fetch, maxRetries: 0 }).sync("products", { intervalMs: 0 });
        const r = await products.search({ text: "coffee cup", k: 1 });
        return { size: products.size, top: r.results[0].id, online };
      });
    assert.deepEqual(await run(), { size: 2, top: "mug", online: true });
    // Frameworks (React 19, Vue) set a property when the element has one of that name.
    const props = await page.evaluate(async () => {
      await import("/dist/element.js");
      const el = document.createElement("quanta-search");
      for (const name of ["src", "collection", "placeholder", "k", "theme", "facets", "currency", "min-score"]) {
        if (name in el) el[name] = "products";
        else el.setAttribute(name, "products");
      }
      el.filter = { price: { $lte: 5 } };
      const object = el.getAttribute("filter");
      el.filter = '{"a":1}';
      const text = el.filter;
      el.filter = undefined;
      return { collection: el.getAttribute("collection"), object, text, gone: el.hasAttribute("filter"), broken: (el.filter = "{oops") && el.filter };
    });
    assert.deepEqual(props, { collection: "products", object: '{"price":{"$lte":5}}', text: { a: 1 }, gone: false, broken: undefined });
    await page.reload();
    await page.evaluate(() => {
      globalThis.__offline = true;
      globalThis.__bundle = { m: "", file: "", bytes: new Uint8Array() };
    });
    assert.deepEqual(await run(), { size: 2, top: "mug", online: true });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
