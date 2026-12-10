// Quanta browser demo. Everything here runs locally: the database is the Rust
// library compiled to WebAssembly, and embeddings come from Quanta's built-in
// hashing embedder, so no network access or model download is needed.
import init, { Quanta, embedText, simdKernel, version } from "./pkg/quanta_wasm.js";

const $ = (id) => document.getElementById(id);
const state = { db: null, dim: 256, source: "" };
const IDB_NAME = "quanta-demo";
const IDB_STORE = "databases";
const IDB_KEY = "search-db";

// ---------------------------------------------------------------- utilities
const fmt = (n, d = 0) => Number(n).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });
const bytes = (b) => {
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${fmt(b / 1024, 1)} KiB`;
  if (b < 1024 ** 3) return `${fmt(b / 1024 ** 2, 1)} MiB`;
  return `${fmt(b / 1024 ** 3, 2)} GiB`;
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function setStatus(el, msg, kind = "") {
  el.textContent = msg;
  el.className = `status ${kind}`;
}

function tile(label, value, sub = "") {
  return `<div class="tile"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div>${sub ? `<div class="sub">${escapeHtml(sub)}</div>` : ""}</div>`;
}

// ---------------------------------------------------------------- tabs
document.querySelectorAll(".tab").forEach((btn) =>
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${btn.dataset.tab}`));
    if (btn.dataset.tab === "storage") refreshStats();
  }),
);

// ---------------------------------------------------------------- data loading
function parseDocuments(name, text) {
  const lower = name.toLowerCase();
  let rows;
  if (lower.endsWith(".json")) {
    rows = JSON.parse(text);
    if (!Array.isArray(rows)) throw new Error("JSON file must contain an array of objects");
  } else if (lower.endsWith(".jsonl")) {
    rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
      try { return JSON.parse(l); } catch { throw new Error(`line ${i + 1} is not valid JSON`); }
    });
  } else if (lower.endsWith(".csv")) {
    rows = parseCsv(text);
  } else {
    rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((t) => ({ text: t }));
  }
  const docs = [];
  rows.forEach((r, i) => {
    if (typeof r === "string") r = { text: r };
    if (!r || typeof r !== "object" || typeof r.text !== "string" || !r.text.trim()) {
      throw new Error(`record ${i + 1} has no "text" field`);
    }
    const { id, ...meta } = r;
    for (const [k, v] of Object.entries(meta)) {
      if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)) && k !== "text") meta[k] = Number(v);
    }
    docs.push({ id: id != null ? String(id) : `doc-${i + 1}`, meta });
  });
  if (!docs.length) throw new Error("no documents found");
  return docs;
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x !== "")) rows.push(row);
  const [header, ...body] = rows;
  if (!header || !header.includes("text")) throw new Error('CSV needs a header row with a "text" column');
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ""])));
}

async function indexDocuments(docs, source) {
  const status = $("data-status");
  const dim = Number($("embed-dim").value);
  setStatus(status, `Embedding and indexing ${fmt(docs.length)} documents…`);
  await tick();
  const t0 = performance.now();
  const db = new Quanta({ dim, metric: "cosine" });
  const chunk = 500;
  for (let i = 0; i < docs.length; i += chunk) {
    const part = docs.slice(i, i + chunk);
    const flat = new Float32Array(part.length * dim);
    part.forEach((d, j) => flat.set(embedText(d.meta.text, dim), j * dim));
    db.upsertBatch(part.map((d) => d.id), flat, part.map((d) => d.meta));
    if (docs.length > chunk) {
      setStatus(status, `Indexed ${fmt(Math.min(i + chunk, docs.length))} / ${fmt(docs.length)}…`);
      await tick();
    }
  }
  const ms = performance.now() - t0;
  useDatabase(db, source);
  setStatus(status, `✓ ${fmt(db.size)} documents from ${source}\n  indexed in ${fmt(ms, 1)} ms (${dim}-dim embeddings)`, "ok");
}

function useDatabase(db, source) {
  if (state.db && state.db !== db) state.db.free();
  state.db = db;
  state.dim = db.dim;
  state.source = source;
  buildFacets();
  $("query").disabled = false;
  $("search-btn").disabled = false;
  $("search-empty").textContent = "Type a query above.";
  updateChips();
  runSearch();
}

function buildFacets() {
  const cats = new Set();
  let hasYear = false;
  const ids = state.db.ids();
  for (const id of ids.slice(0, 20000)) {
    const m = state.db.get(id)?.metadata;
    if (!m) continue;
    if (m.category != null) cats.add(String(m.category));
    if (typeof m.year === "number") hasYear = true;
  }
  const sel = $("f-category");
  sel.innerHTML = `<option value="">any</option>` + [...cats].sort().map((c) => `<option>${escapeHtml(c)}</option>`).join("");
  sel.disabled = cats.size === 0;
  $("f-year-min").disabled = $("f-year-max").disabled = !hasYear;
  syncFilterFromBuilder();
}

$("load-sample").addEventListener("click", async () => {
  try {
    const res = await fetch("data/sample-docs.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const docs = parseDocuments("sample.json", await res.text());
    await indexDocuments(docs, "the sample dataset");
    $("query").value ||= "searching vectors on small devices";
    runSearch();
  } catch (e) {
    setStatus($("data-status"), `Could not load sample: ${e.message}`, "err");
  }
});

$("doc-file").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  try {
    await indexDocuments(parseDocuments(file.name, await file.text()), file.name);
  } catch (e) {
    setStatus($("data-status"), `Could not read ${file.name}: ${e.message}`, "err");
  }
  ev.target.value = "";
});

// ---------------------------------------------------------------- filters
function syncFilterFromBuilder() {
  const f = {};
  const cat = $("f-category").value;
  if (cat) f.category = cat;
  const min = $("f-year-min").value, max = $("f-year-max").value;
  if (min !== "" || max !== "") {
    f.year = {};
    if (min !== "") f.year.$gte = Number(min);
    if (max !== "") f.year.$lte = Number(max);
  }
  $("filter-json").value = JSON.stringify(f);
  updateFilterSummary(f);
}

function currentFilter() {
  const text = $("filter-json").value.trim();
  if (!text) return {};
  try {
    const f = JSON.parse(text);
    $("filter-error").textContent = "";
    return f;
  } catch (e) {
    $("filter-error").textContent = `Filter is not valid JSON: ${e.message}`;
    return null;
  }
}

function updateFilterSummary(f) {
  const n = Object.keys(f || {}).length;
  $("filter-summary").textContent = n ? JSON.stringify(f) : "none";
}

["f-category", "f-year-min", "f-year-max"].forEach((id) =>
  $(id).addEventListener("input", () => { syncFilterFromBuilder(); runSearch(); }),
);
$("filter-json").addEventListener("input", () => {
  const f = currentFilter();
  if (f) { updateFilterSummary(f); runSearch(); }
});

// ---------------------------------------------------------------- search
let debounce;
$("query").addEventListener("input", () => { clearTimeout(debounce); debounce = setTimeout(runSearch, 120); });
$("k").addEventListener("input", runSearch);
$("search-form").addEventListener("submit", (e) => { e.preventDefault(); runSearch(); });

function runSearch() {
  const list = $("results");
  if (!state.db) return;
  const text = $("query").value.trim();
  if (!text) {
    list.innerHTML = "";
    $("search-meta").textContent = "";
    $("search-empty").hidden = false;
    return;
  }
  const filter = currentFilter();
  if (filter === null) return;
  const k = Math.max(1, Math.min(100, Number($("k").value) || 5));
  const q = embedText(text, state.dim);
  if (q.every((x) => x === 0)) return;
  let hits;
  const t0 = performance.now();
  try {
    hits = state.db.search(q, k, { filter });
  } catch (e) {
    $("filter-error").textContent = e.message;
    return;
  }
  const ms = performance.now() - t0;
  $("filter-error").textContent = "";
  $("search-meta").textContent = `${hits.length} result${hits.length === 1 ? "" : "s"} from ${fmt(state.db.size)} records in ${fmt(ms, 2)} ms`;
  $("search-empty").hidden = hits.length > 0;
  if (!hits.length) $("search-empty").textContent = "No records match this filter.";
  list.innerHTML = hits.map((h, i) => {
    const sim = 1 - h.distance;
    const m = h.metadata || {};
    const chips = Object.entries(m).filter(([key]) => key !== "text")
      .map(([key, v]) => `<span>${escapeHtml(key)}: ${escapeHtml(typeof v === "object" ? JSON.stringify(v) : v)}</span>`).join("");
    return `<li class="result">
      <div class="rank">${i + 1}</div>
      <div><p class="text">${escapeHtml(m.text ?? "(no text)")}</p>
        <div class="id">${escapeHtml(h.id)}</div><div class="meta">${chips}</div></div>
      <div class="score"><b>${fmt(sim * 100, 1)}%</b><small>similarity</small>
        <div class="bar"><i style="width:${Math.max(0, Math.min(1, sim)) * 100}%"></i></div></div>
    </li>`;
  }).join("");
}

// ---------------------------------------------------------------- benchmark
function makeRandom(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(Math.max(next(), 1e-12))) * Math.cos(2 * Math.PI * next());
  return { next, gauss };
}

/** Clustered Gaussian data — real embeddings are clustered too. */
function clusteredData(n, dim, seed, centers) {
  const r = makeRandom(seed);
  const out = new Float32Array(n * dim);
  for (let i = 0; i < n; i++) {
    const c = Math.floor(r.next() * centers.count);
    const spread = centers.spread[c];
    for (let d = 0; d < dim; d++) out[i * dim + d] = centers.data[c * dim + d] + r.gauss() * spread;
  }
  return out;
}

function makeCenters(count, dim, seed) {
  const r = makeRandom(seed);
  const data = new Float32Array(count * dim);
  for (let i = 0; i < data.length; i++) data[i] = r.gauss();
  const spread = Array.from({ length: count }, () => 0.2 + r.next() * 0.4);
  return { count, data, spread };
}

let benchRunning = false;
$("b-run").addEventListener("click", async () => {
  if (benchRunning) return;
  const status = $("b-status");
  const n = Math.round(Number($("b-n").value));
  const dim = Math.round(Number($("b-dim").value));
  const k = Math.round(Number($("b-k").value));
  const nq = Math.round(Number($("b-q").value));
  const efs = $("b-ef").value.split(",").map((x) => Math.round(Number(x.trim()))).filter((x) => x > 0);
  const usePq = $("b-pq").checked;
  if (!(n >= 100 && dim >= 2 && k >= 1 && nq >= 1 && efs.length)) {
    setStatus(status, "Please enter valid positive numbers.", "err");
    return;
  }
  benchRunning = true;
  $("b-run").disabled = true;
  const bar = $("b-bar");
  $("b-empty").hidden = true;
  let db;
  try {
    setStatus(status, "Generating data…");
    await tick();
    const centers = makeCenters(100, dim, 7);
    const base = clusteredData(n, dim, 1, centers);
    const queries = clusteredData(nq, dim, 2, centers);

    db = new Quanta({
      dim,
      metric: "l2",
      pq: { enabled: usePq, train_after: Math.min(n, 5000) },
      search: { exact_threshold: 0 },
    });
    const t0 = performance.now();
    const chunk = 1000;
    for (let i = 0; i < n; i += chunk) {
      const m = Math.min(chunk, n - i);
      const ids = Array.from({ length: m }, (_, j) => String(i + j));
      db.upsertBatch(ids, base.subarray(i * dim, (i + m) * dim), undefined);
      bar.style.width = `${((i + m) / n) * 70}%`;
      setStatus(status, `Indexing ${fmt(i + m)} / ${fmt(n)} vectors…`);
      await tick();
    }
    const buildMs = performance.now() - t0;

    setStatus(status, "Computing exact ground truth…");
    await tick();
    const truth = [];
    for (let q = 0; q < nq; q++) {
      truth.push(new Set(db.search(queries.subarray(q * dim, (q + 1) * dim), k, { exact: true, includeMetadata: false }).map((h) => h.id)));
      if (q % 50 === 0) { bar.style.width = `${70 + (q / nq) * 10}%`; await tick(); }
    }

    const rows = [];
    for (const [ei, ef] of efs.entries()) {
      setStatus(status, `Measuring ef=${ef}…`);
      await tick();
      const lat = [];
      let hits = 0;
      const t1 = performance.now();
      for (let q = 0; q < nq; q++) {
        const s = performance.now();
        const res = db.search(queries.subarray(q * dim, (q + 1) * dim), k, { ef, includeMetadata: false });
        lat.push(performance.now() - s);
        for (const h of res) if (truth[q].has(h.id)) hits++;
      }
      const total = performance.now() - t1;
      lat.sort((a, b) => a - b);
      rows.push({ ef, recall: hits / (nq * k), mean: total / nq, p95: lat[Math.floor(lat.length * 0.95)], qps: (nq / total) * 1000 });
      bar.style.width = `${80 + ((ei + 1) / efs.length) * 20}%`;
    }

    const st = db.stats();
    const searchRam = st.graph_bytes + (st.pq_trained ? st.code_bytes : st.vector_ram_bytes);
    const best = rows.reduce((a, b) => (b.recall > a.recall ? b : a));
    $("b-tiles").innerHTML = [
      tile("Index", st.pq_trained ? "HNSW + PQ" : "HNSW", st.pq_trained ? `${st.pq_code_bytes} B/vector · ${fmt(st.compression_ratio)}× smaller` : "full-precision f32"),
      tile("Build", `${fmt(buildMs / 1000, 2)} s`, `${fmt((n / buildMs) * 1000)} inserts / s`),
      tile("Best recall@" + k, fmt(best.recall, 3), `at ef=${best.ef}`),
      tile("Search-path RAM", bytes(searchRam), `raw f32 data: ${bytes(n * dim * 4)}`),
      tile("Vectors", fmt(n), `${dim} dims · ${fmt(nq)} queries`),
      tile("SIMD", st.simd, "WebAssembly kernel"),
    ].join("");
    const tbody = $("b-table").querySelector("tbody");
    tbody.innerHTML = rows.map((r) => `<tr><td>${r.ef}</td><td>${fmt(r.recall, 3)}</td><td>${fmt(r.mean, 3)} ms</td><td>${fmt(r.p95, 3)} ms</td><td>${fmt(r.qps)}</td></tr>`).join("");
    $("b-table").hidden = false;
    setStatus(status, `✓ Done in ${fmt((performance.now() - t0) / 1000, 1)} s`, "ok");
  } catch (e) {
    setStatus(status, `Benchmark failed: ${e.message}`, "err");
  } finally {
    db?.free();
    benchRunning = false;
    $("b-run").disabled = false;
  }
});

// ---------------------------------------------------------------- storage
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbRequest(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, mode);
    const req = fn(tx.objectStore(IDB_STORE));
    tx.oncomplete = () => { db.close(); resolve(req.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

function requireDb() {
  if (!state.db) throw new Error("Load or open a database first (Search tab).");
  return state.db;
}

async function storageAction(fn) {
  const status = $("s-status");
  try {
    setStatus(status, await fn(), "ok");
  } catch (e) {
    setStatus(status, e.message, "err");
  }
  refreshStats();
}

$("s-save").addEventListener("click", () => storageAction(async () => {
  const data = requireDb().toBytes();
  await idbRequest("readwrite", (s) => s.put({ bytes: data, source: state.source, saved: new Date().toISOString() }, IDB_KEY));
  return `✓ Saved ${bytes(data.length)} to IndexedDB. It will survive page reloads.`;
}));

$("s-load").addEventListener("click", () => storageAction(async () => {
  const rec = await idbRequest("readonly", (s) => s.get(IDB_KEY));
  if (!rec) throw new Error("Nothing saved yet — use “Save to browser storage” first.");
  useDatabase(Quanta.fromBytes(rec.bytes), `browser storage (saved ${new Date(rec.saved).toLocaleString()})`);
  setStatus($("data-status"), `✓ ${fmt(state.db.size)} records from ${state.source}`, "ok");
  return `✓ Loaded ${fmt(state.db.size)} records (${bytes(rec.bytes.length)}).`;
}));

$("s-download").addEventListener("click", () => storageAction(async () => {
  const data = requireDb().toBytes();
  const url = URL.createObjectURL(new Blob([data], { type: "application/octet-stream" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: "quanta.qdb" });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return `✓ Downloaded quanta.qdb (${bytes(data.length)}). Open it from Rust or Python with Database.open().`;
}));

$("s-open").addEventListener("change", (ev) => storageAction(async () => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return "";
  const db = Quanta.fromBytes(new Uint8Array(await file.arrayBuffer()));
  useDatabase(db, file.name);
  setStatus($("data-status"), `✓ ${fmt(db.size)} records from ${file.name}\n  (text queries use the built-in embedder with ${db.dim} dims)`, "ok");
  return `✓ Opened ${file.name}: ${fmt(db.size)} records, ${db.dim} dims.`;
}));

$("s-compact").addEventListener("click", () => storageAction(async () => {
  const db = requireDb();
  const before = db.stats().deleted;
  db.compact();
  return `✓ Compacted: removed ${fmt(before)} deleted records.`;
}));

$("s-clear").addEventListener("click", () => storageAction(async () => {
  await idbRequest("readwrite", (s) => s.delete(IDB_KEY));
  return "✓ Deleted the saved copy from browser storage.";
}));

function refreshStats() {
  if (!state.db) return;
  const st = state.db.stats();
  const size = state.db.toBytes().length;
  $("s-tiles").innerHTML = [
    tile("Records", fmt(st.count), st.deleted ? `${fmt(st.deleted)} deleted` : "no deleted records"),
    tile("Dimensions", st.dim, `metric: ${st.metric}`),
    tile("Compression", st.pq_trained ? `${fmt(st.compression_ratio)}×` : "off", st.pq_trained ? `${st.pq_code_bytes} B per vector` : "trains after 5,000 records"),
    tile("Serialized size", bytes(size), ".qdb file"),
  ].join("");
  $("s-stats").textContent = JSON.stringify({ source: state.source, ...st, config: state.db.config() }, null, 2);
}

function updateChips() {
  const chips = [`<span class="chip good">WebAssembly ✓</span>`, `<span class="chip">SIMD: ${escapeHtml(simdKernel())}</span>`, `<span class="chip">v${escapeHtml(version())}</span>`];
  if (state.db) chips.push(`<span class="chip">${fmt(state.db.size)} records</span>`);
  $("env-chips").innerHTML = chips.join("");
}

// ---------------------------------------------------------------- start
(async () => {
  try {
    await init();
    updateChips();
    $("foot-version").textContent = `v${version()}`;
  } catch (e) {
    $("env-chips").innerHTML = `<span class="chip">failed to load WebAssembly</span>`;
    setStatus($("data-status"), `Could not start: ${e.message}. Serve this folder over HTTP (see README) — browsers block WebAssembly on file:// URLs.`, "err");
  }
})();
