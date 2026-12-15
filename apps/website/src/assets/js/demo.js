// Live demo: the Quanta engine (WebAssembly) searching a catalogue held in this page.
import init, { Quanta, embedText, simdKernel } from "../engine/quanta_wasm.js";

const DIM = 512; // same as Quanta Cloud's built-in embedder
const COLORS = ["#6d63ff", "#22b8a0", "#f0a540", "#e2557a", "#3b82f6", "#8b5cf6", "#0ea5e9", "#14b8a6"];
const $ = (id) => document.getElementById(id);
const state = { category: null, inStock: false, maxPrice: null };
let db;
let products = new Map();
const times = [];
let searchingSince = 0;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
}

function colorFor(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

function add(p) {
  const text = `${p.name}. ${p.description}`;
  db.upsert(p.id, embedText(text, DIM), { category: p.category, price: p.price, in_stock: p.in_stock });
  products.set(p.id, p);
}

function filter() {
  const f = {};
  if (state.category) f.category = state.category;
  if (state.inStock) f.in_stock = true;
  if (state.maxPrice) f.price = { $lt: state.maxPrice };
  return Object.keys(f).length ? f : undefined;
}

function run() {
  const q = $("q").value.trim();
  const box = $("results");
  box.replaceChildren();
  const f = filter();
  const label = [state.category, state.inStock && "in stock", state.maxPrice && `under $${state.maxPrice}`].filter(Boolean).join(" · ");
  $("filters-label").textContent = label ? `Filter: ${label}` : "";
  if (!q) {
    $("meta").textContent = `${db.size.toLocaleString()} products on this device. Type to search.`;
    return;
  }
  const query = embedText(q, DIM);
  if (query.every((x) => x === 0)) {
    $("meta").textContent = "Type a few more words.";
    return;
  }
  const t0 = performance.now();
  const hits = db.search(query, 8, { filter: f });
  const ms = performance.now() - t0;
  times.push(ms);
  if (times.length > 50) times.shift();
  $("st-latency").textContent = `${ms.toFixed(2)} ms`;
  $("st-avg").textContent = `${(times.reduce((a, b) => a + b, 0) / times.length).toFixed(2)} ms`;
  $("meta").textContent = `${hits.length} results in ${ms.toFixed(2)} ms · searched ${db.size.toLocaleString()} products locally`;
  if (hits.length === 0) {
    box.append(el("p", { class: "muted", style: "padding:24px 20px" }, "No products match these filters."));
    return;
  }
  for (const h of hits) {
    const p = products.get(h.id);
    const thumb = el("div", { class: "thumb", style: `background:${colorFor(p.category)}` }, p.name.slice(0, 1));
    const mid = el("div", { style: "min-width:0" }, el("b", {}, p.name), el("div", { class: "desc" }, p.description));
    const right = el(
      "div",
      { class: "price" },
      `$${Number(p.price).toFixed(2)}`,
      el("div", { class: "score" }, p.in_stock ? `${(1 - h.distance).toFixed(2)} match` : "out of stock"),
    );
    box.append(el("div", { class: "result" }, thumb, mid, right));
  }
}

function chip(label, value) {
  const b = el("button", { class: "chip", type: "button", "aria-pressed": "false" }, label);
  b.addEventListener("click", () => {
    state.category = state.category === value ? null : value;
    for (const c of $("cats").children) c.setAttribute("aria-pressed", String(c === b && state.category === value));
    run();
  });
  return b;
}

function updateStatus() {
  const online = navigator.onLine;
  $("st-status").replaceChildren(el("span", { class: `status-dot${online ? "" : " off"}` }), online ? "Online (not needed)" : "Offline: still searching");
  $("st-records").textContent = db.size.toLocaleString();
}

async function main() {
  const [, list] = await Promise.all([init(), fetch(new URL("../demo-products.json", import.meta.url)).then((r) => r.json())]);
  db = new Quanta({ dim: DIM, metric: "cosine" });
  list.forEach(add);
  $("st-engine").textContent = `Quanta ${simdKernel() === "wasm-simd128" ? "WASM SIMD" : "WASM"}`;
  for (const c of [...new Set(list.map((p) => p.category))].sort()) $("cats").append(chip(c, c));
  $("q").disabled = false;
  $("grow").disabled = false;
  $("q").value = "boots for wet hikes";
  $("q").addEventListener("input", run);
  $("demo-form").addEventListener("submit", (e) => e.preventDefault());
  $("instock").addEventListener("click", (e) => {
    state.inStock = !state.inStock;
    e.currentTarget.setAttribute("aria-pressed", String(state.inStock));
    run();
  });
  for (const b of document.querySelectorAll("[data-max]")) {
    b.addEventListener("click", () => {
      const v = Number(b.dataset.max);
      state.maxPrice = state.maxPrice === v ? null : v;
      document.querySelectorAll("[data-max]").forEach((x) => x.setAttribute("aria-pressed", String(Number(x.dataset.max) === state.maxPrice)));
      run();
    });
  }
  $("grow").addEventListener("click", grow);
  addEventListener("online", updateStatus);
  addEventListener("offline", updateStatus);
  updateStatus();
  // Count network requests made after the engine and data loaded: searches make none.
  searchingSince = performance.now();
  new PerformanceObserver((l) => {
    const n = performance.getEntriesByType("resource").filter((e) => e.startTime > searchingSince).length;
    $("st-net").textContent = String(n);
  }).observe({ type: "resource", buffered: true });
  run();
  document.body.dataset.demoReady = "1";
}

const ADJ = ["Lightweight", "Waterproof", "Insulated", "Packable", "Breathable", "Rugged", "Compact", "Classic", "Ultralight", "Warm", "Quick-dry", "Recycled"];
const NOUN = [["shoes", "running shoes"], ["shoes", "hiking boots"], ["jackets", "rain jacket"], ["jackets", "down jacket"], ["camping", "tent"], ["camping", "sleeping bag"], ["bags", "backpack"], ["clothing", "hiking pants"], ["accessories", "sunglasses"], ["electronics", "headlamp"], ["fitness", "yoga mat"], ["cycling", "bike helmet"]];
const USE = ["for city walks", "for long trails", "for winter camping", "for rainy commutes", "for summer festivals", "for alpine climbs", "for beach days", "for gym sessions", "for road trips", "for kids"];

async function grow() {
  const btn = $("grow");
  btn.disabled = true;
  btn.textContent = "Adding…";
  const start = products.size;
  const t0 = performance.now();
  for (let i = 0; i < 10000; i++) {
    const n = start + i;
    const [cat, noun] = NOUN[n % NOUN.length];
    const name = `${ADJ[(n * 7) % ADJ.length]} ${noun}`;
    add({ id: `gen-${n}`, name, description: `${name} ${USE[(n * 3) % USE.length]}, model ${n}`, category: cat, price: 10 + ((n * 37) % 290), in_stock: n % 5 !== 0 });
    if (i % 1000 === 999) {
      btn.textContent = `Adding… ${(i + 1).toLocaleString()}`;
      await new Promise((r) => setTimeout(r));
    }
  }
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  btn.textContent = `Added 10,000 in ${secs} s · add more`;
  btn.disabled = false;
  times.length = 0;
  updateStatus();
  run();
}

main().catch((e) => {
  $("meta").textContent = `The demo couldn't start: ${e.message}. It needs a browser with WebAssembly.`;
});
