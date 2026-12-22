// Quanta Studio: spreadsheet -> offline AI search, entirely in the browser.
// Data never leaves the device: parsing, embedding and indexing run here (WebAssembly),
// projects are kept in IndexedDB, and the result is downloaded as a static bundle.
import { buildCollection, createManifest, decodeText, guessDisplay, parseCsv, parseJsonRows, MemoryStorage } from "../sdk/dist/index.js";
import "../sdk/dist/element.js";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const root = $("#studio");
const SITE = root.dataset.site.replace(/\/+$/, "");
const SDK = root.dataset.sdk; // installable package, hosted with this site
const ROLES = ["title", "body", "subtitle", "badge", "url"];
const MAX_FILE = 80 * 1024 * 1024;

const state = {
  rows: [],
  columns: [], // { name, kind: number|boolean|text|long|url|image|id, example }
  source: "",
  projectId: null,
  map: { text: new Set(), id: "", title: "", body: "", subtitle: "", badge: "", url: "" },
  built: null,
  buildMs: 0,
};

// ---------------------------------------------------------------- steps
let maxStep = 1;
function go(step) {
  step = Math.max(1, Math.min(step, maxStep));
  for (const p of $$("[data-panel]", root)) p.hidden = Number(p.dataset.panel) !== step;
  for (const b of $$("[data-step]", root)) {
    const n = Number(b.dataset.step);
    b.disabled = n > maxStep;
    b.classList.toggle("done", n < step);
    if (n === step) b.setAttribute("aria-current", "step");
    else b.removeAttribute("aria-current");
  }
  root.dataset.step = String(step);
  const top = root.getBoundingClientRect().top + scrollY - 90;
  if (scrollY > top) scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}
/** The fields changed after a build: the old result must not be tried or published any more. */
function invalidate() {
  if (!state.built) return;
  state.built = null;
  maxStep = 2;
  go(2);
}
function unlock(step) {
  maxStep = Math.max(maxStep, step);
}
root.addEventListener("click", (e) => {
  const b = e.target.closest("[data-step],[data-go]");
  if (b && !b.disabled) go(Number(b.dataset.step ?? b.dataset.go));
});

// ---------------------------------------------------------------- 1: data
const drop = $("#drop");
const fileInput = $("#file");
const errorEl = $("#data-error");
function showError(msg) {
  errorEl.textContent = msg;
  errorEl.hidden = !msg;
}
drop.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});
for (const ev of ["dragenter", "dragover"]) {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
}
for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) openFile(f);
});
fileInput.addEventListener("change", () => {
  const f = fileInput.files?.[0];
  if (f) openFile(f);
  fileInput.value = "";
});

async function openFile(file) {
  showError("");
  if (file.size > MAX_FILE) return showError(`That file is ${(file.size / 1048576).toFixed(0)} MB. Studio handles up to 80 MB; for bigger data use the command-line builder (see the docs on static bundles).`);
  try {
    const text = decodeText(await file.arrayBuffer());
    const rows = parseText(text, file.name);
    useRows(rows, file.name.replace(/\.[^.]+$/, ""));
  } catch (e) {
    showError(`Couldn't read ${file.name}: ${e.message}`);
  }
}

function parseText(text, name = "") {
  const t = text.trim();
  if (!t) throw new Error("the file is empty");
  const json = /\.(json|ndjson|jsonl)$/i.test(name) || /^[[{]/.test(t);
  const rows = json ? parseJsonRows(t) : parseCsv(t);
  const objects = rows.filter((r) => r && typeof r === "object" && !Array.isArray(r));
  if (!objects.length) throw new Error(json ? "no objects found in the JSON" : "no rows found; the first row must hold column names");
  return objects.map((r) => flatten(r));
}

/** Nested JSON becomes dotted columns; arrays of scalars become lists. */
function flatten(row, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(row)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length && !prefix.includes(".")) flatten(v, key, out);
    else if (Array.isArray(v)) out[key] = v.every((x) => x === null || typeof x !== "object") ? v.join(", ") : JSON.stringify(v);
    else if (v && typeof v === "object") out[key] = JSON.stringify(v);
    else out[key] = v;
  }
  return out;
}

for (const b of $$("[data-sample]")) {
  b.addEventListener("click", async () => {
    showError("");
    const kind = b.dataset.sample;
    if (kind === "paste") {
      $("#paste").hidden = false;
      $("#paste-text").focus();
      return;
    }
    b.classList.add("loading");
    try {
      const url = kind === "products" ? "../demo-products.json" : "../samples/faq.json";
      const rows = await (await fetch(new URL(url, import.meta.url))).json();
      useRows(rows, kind === "products" ? "products" : "help");
      if (kind === "products") $("#currency").value = "USD";
    } catch (e) {
      showError(`Couldn't load the sample: ${e.message}`);
    } finally {
      b.classList.remove("loading");
    }
  });
}
$("#paste").addEventListener("submit", (e) => {
  e.preventDefault();
  showError("");
  try {
    useRows(parseText($("#paste-text").value), "my-search");
  } catch (err) {
    showError(`Couldn't read that: ${err.message}`);
  }
});

function useRows(rows, name, saved) {
  state.rows = rows;
  state.columns = analyze(rows);
  state.source = name;
  state.projectId = saved?.id ?? null;
  state.built = null;
  $("#col-name").value = saved?.name ?? slug(name);
  $("#currency").value = saved?.currency ?? "";
  state.map = saved?.map ? { ...saved.map, text: new Set(saved.map.text) } : defaultMap(state.columns);
  renderFields();
  maxStep = 2;
  go(2);
}

function analyze(rows) {
  const names = [];
  const seen = new Set();
  for (const r of rows.slice(0, 500)) for (const k of Object.keys(r)) if (!seen.has(k)) seen.add(k), names.push(k);
  return names.map((name) => {
    const vals = rows.slice(0, 500).map((r) => r[name]).filter((v) => v !== undefined && v !== null && v !== "");
    const example = vals[0] ?? "";
    let kind = "text";
    if (vals.length && vals.every((v) => typeof v === "number")) kind = "number";
    else if (vals.length && vals.every((v) => typeof v === "boolean")) kind = "boolean";
    else if (vals.length && vals.every((v) => /^https?:\/\/\S+\.(png|jpe?g|gif|webp|avif|svg)(\?\S*)?$/i.test(String(v)))) kind = "image";
    else if (vals.length && vals.every((v) => /^(https?:\/\/|\/)\S*$/.test(String(v)))) kind = "url";
    else {
      const avg = vals.reduce((a, v) => a + String(v).length, 0) / (vals.length || 1);
      const unique = new Set(vals.map(String)).size;
      if (/^(id|_id|sku|key|uuid)$/i.test(name) || (unique === vals.length && vals.length > 5 && avg < 24 && !/\s/.test(String(example)))) kind = "id";
      else if (avg > 60) kind = "long";
      // A few values that repeat: a category (good for chips and filters).
      else if (avg < 32 && unique < vals.length && unique <= Math.max(2, Math.min(12, vals.length / 2))) kind = "category";
    }
    return { name, kind, example: String(example) };
  });
}

function defaultMap(cols) {
  const names = cols.map((c) => c.name);
  const g = guessDisplay(names);
  const kind = Object.fromEntries(cols.map((c) => [c.name, c.kind]));
  const text = new Set(cols.filter((c) => c.kind === "text" || c.kind === "long").map((c) => c.name));
  if (!text.size) for (const c of cols) if (c.kind === "category") text.add(c.name);
  const title = g.title ?? cols.find((c) => c.kind === "text")?.name ?? "";
  const body = g.body ?? cols.find((c) => c.kind === "long" && c.name !== title)?.name ?? "";
  const subtitle = g.subtitle && kind[g.subtitle] === "category" ? g.subtitle : cols.find((c) => c.kind === "category")?.name ?? "";
  const badge = g.badge && kind[g.badge] === "number" ? g.badge : "";
  const url = cols.find((c) => c.kind === "url")?.name ?? "";
  const id = cols.find((c) => c.kind === "id")?.name ?? "";
  if (subtitle) text.add(subtitle);
  return { text, id, title, body, subtitle, badge, url };
}

// ---------------------------------------------------------------- 2: fields
function renderFields() {
  const n = state.rows.length;
  $("#data-summary").textContent = `${n.toLocaleString()} ${n === 1 ? "row" : "rows"} and ${state.columns.length} columns from “${state.source}”. We picked sensible defaults; adjust anything.`;
  const tbody = $("#fields tbody");
  tbody.innerHTML = "";
  for (const c of state.columns) {
    const tr = document.createElement("tr");
    const cell = (html) => {
      const td = document.createElement("td");
      td.innerHTML = html;
      tr.append(td);
      return td;
    };
    cell(`<span class="col-name"></span><span class="kind kind-${c.kind}">${c.kind}</span>`).querySelector(".col-name").textContent = c.name;
    cell(`<span class="example"></span>`).querySelector(".example").textContent = c.example.length > 70 ? c.example.slice(0, 70) + "…" : c.example;
    const check = cell(`<label class="tick"><input type="checkbox" aria-label="Search in ${attr(c.name)}"><i></i></label>`).querySelector("input");
    check.checked = state.map.text.has(c.name);
    check.addEventListener("change", () => {
      check.checked ? state.map.text.add(c.name) : state.map.text.delete(c.name);
      invalidate();
      validate();
    });
    for (const role of ROLES) {
      const r = cell(`<label class="tick radio"><input type="checkbox" aria-label="${role} ${attr(c.name)}"><i></i></label>`).querySelector("input");
      r.dataset.role = role;
      r.checked = state.map[role] === c.name;
      r.addEventListener("change", () => {
        state.map[role] = r.checked ? c.name : "";
        for (const o of $$(`input[data-role="${role}"]`, tbody)) if (o !== r) o.checked = false;
        invalidate();
      });
    }
    tbody.append(tr);
  }
  const idSel = $("#id-field");
  idSel.innerHTML = `<option value="">Row number</option>` + state.columns.map((c) => `<option>${esc(c.name)}</option>`).join("");
  idSel.value = state.map.id;
  validate();
}
$("#id-field").addEventListener("change", (e) => {
  state.map.id = e.target.value;
  invalidate();
});
$("#currency").addEventListener("change", invalidate);
$("#col-name").addEventListener("input", invalidate);

function validate() {
  const ok = state.map.text.size > 0;
  $("#build").disabled = !ok;
  $("#build").title = ok ? "" : "Tick at least one “Search in” column";
}

// ---------------------------------------------------------------- build
$("#build").addEventListener("click", build);

async function build() {
  const nameInput = $("#col-name");
  const name = slug(nameInput.value) || "search";
  nameInput.value = name;
  const overlay = $("#building");
  const bar = $("#build-bar");
  const detail = $("#build-detail");
  overlay.hidden = false;
  bar.style.width = "0%";
  detail.textContent = "Starting the engine";
  const started = performance.now();
  try {
    const text = [...state.map.text];
    const display = {};
    for (const role of ROLES) if (state.map[role]) display[role] = state.map[role];
    if (display.badge && $("#currency").value) display.currency = $("#currency").value;
    const built = await buildCollection(name, state.rows, {
      text,
      id: state.map.id || undefined,
      display,
      onProgress: (done, total) => {
        bar.style.width = `${Math.round((done / total) * 100)}%`;
        detail.textContent = `Understanding ${done.toLocaleString()} of ${total.toLocaleString()}`;
      },
    });
    state.buildMs = performance.now() - started;
    // A short beat so tiny builds don't flash.
    await new Promise((r) => setTimeout(r, Math.max(0, 650 - state.buildMs)));
    state.built = built;
    await saveProject(name);
    renderTry();
    renderPublish();
    unlock(4);
    go(3);
  } catch (e) {
    showError("");
    alertIn("#data-summary", `Build failed: ${e.message}`);
  } finally {
    overlay.hidden = true;
  }
}

function alertIn(sel, msg) {
  const el = $(sel);
  el.textContent = msg;
  el.classList.add("bad-text");
  setTimeout(() => el.classList.remove("bad-text"), 4000);
}

// ---------------------------------------------------------------- 3: try
function renderTry() {
  const b = state.built;
  const host = $("#preview");
  host.innerHTML = "";
  const el = document.createElement("quanta-search");
  const files = bundleFiles(b);
  el.fetchImpl = async (url) => {
    const path = new URL(String(url)).pathname.split("/").pop();
    const body = files[path];
    return body ? new Response(body) : new Response("not found", { status: 404 });
  };
  el.storage = new MemoryStorage();
  el.setAttribute("theme", document.documentElement.dataset.theme === "light" ? "light" : "dark");
  el.setAttribute("placeholder", placeholderFor(b));
  el.setAttribute("collection", b.name);
  el.setAttribute("src", "https://preview.quanta.invalid/search/");
  host.append(el);
  el.addEventListener("quanta-ready", () => {
    const first = state.rows.find((r) => r[state.map.title])?.[state.map.title];
    const words = String(first ?? "").split(/\s+/).filter((w) => w.length > 3).slice(0, 2).join(" ");
    if (words) el.value = words.toLowerCase();
  }, { once: true });
  el.addEventListener("quanta-select", (e) => e.preventDefault());
  $("#preview-url").textContent = `your-site.com/${b.name}`;
  countUp($("#st-records"), b.entry.records, (v) => Math.round(v).toLocaleString());
  countUp($("#st-size"), b.bytes.length, (v) => fmtBytes(Math.round(v)));
  countUp($("#st-time"), state.buildMs, (v) => (state.buildMs < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`));
  // A moment of celebration: the preview glows in, the tiles light up one after another.
  const frame = $(".preview-frame", root);
  frame.classList.remove("celebrate");
  void frame.offsetWidth;
  frame.classList.add("celebrate");
  $$(".stat-tile", root).forEach((t, i) => {
    t.classList.remove("pop");
    void t.offsetWidth;
    t.style.animationDelay = `${120 + i * 90}ms`;
    t.classList.add("pop");
  });
  const sk = $("#st-skipped");
  sk.hidden = !b.skipped.length;
  if (b.skipped.length) sk.textContent = `${b.skipped.length} row(s) skipped, e.g. row ${b.skipped[0].index + 2}: ${b.skipped[0].reason}.`;
}

function placeholderFor(b) {
  const t = state.map.title.toLowerCase();
  if (/question|faq/.test(t) || /help|faq/.test(b.name)) return "Ask a question…";
  if (/price/.test(state.map.badge)) return "Search products…";
  return `Search ${b.name.replace(/[-_]/g, " ")}…`;
}

// Re-theme the preview with the site toggle.
new MutationObserver(() => {
  const el = $("#preview quanta-search");
  el?.setAttribute("theme", document.documentElement.dataset.theme === "light" ? "light" : "dark");
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

// ---------------------------------------------------------------- 4: publish
function bundleFiles(b) {
  return { "quanta.json": JSON.stringify(createManifest([b], { name: b.name }), null, 2) + "\n", [b.file]: b.bytes };
}

let codeTab = "html";
function snippet(kind) {
  const b = state.built;
  const ph = placeholderFor(b);
  const script = `${SITE}/assets/quanta-search.js`;
  if (kind === "html") {
    return `<!-- 1. Load the search component (once per page) -->
<script type="module" src="${script}"></script>

<!-- 2. Put the search box where you want it -->
<quanta-search src="search/" collection="${b.name}"
  placeholder="${ph}"></quanta-search>`;
  }
  if (kind === "js") {
    return `// npm install ${SDK}
import { Quanta } from "quanta-search";

const quanta = Quanta.static("/search/");        // the folder you uploaded
const ${camel(b.name)} = await quanta.sync("${b.name}"); // downloads once, then offline

const { results } = await ${camel(b.name)}.search({ text: "what the user typed", k: 5 });
console.log(results); // [{ id, score, metadata: { ... } }]`;
  }
  return `// npm install ${SDK}
import "quanta-search/element"; // registers <quanta-search>

export function Search() {
  return (
    <quanta-search src="/search/" collection="${b.name}"
      placeholder="${ph}" />
  );
}`;
}
function renderSnippet() {
  $("#snippet").textContent = snippet(codeTab);
  $("#snippet-note").textContent =
    codeTab === "html"
      ? "Works on any page: plain HTML, WordPress, Shopify, Webflow. The search box styles itself and follows light/dark mode."
      : codeTab === "js"
        ? "Build your own UI on top. Searches run on the device in about a millisecond and keep working offline."
        : "Works the same in Vue, Svelte, Angular and Next.js (client components).";
}
for (const t of $$("[data-code]")) {
  t.addEventListener("click", () => {
    codeTab = t.dataset.code;
    for (const o of $$("[data-code]")) o.setAttribute("aria-selected", String(o === t));
    renderSnippet();
  });
}
for (const t of $$("[data-host]")) {
  t.addEventListener("click", () => {
    for (const o of $$("[data-host]")) o.setAttribute("aria-selected", String(o === t));
    for (const p of $$("[data-host-panel]")) p.hidden = p.dataset.hostPanel !== t.dataset.host;
  });
}

function renderPublish() {
  const b = state.built;
  $("#dl-detail").textContent = `search/quanta.json + search/${b.file} (${fmtBytes(b.bytes.length)}) + a sample index.html`;
  renderSnippet();
}

$("#dl-zip").addEventListener("click", () => {
  const b = state.built;
  if (!b) return;
  const files = bundleFiles(b);
  const enc = new TextEncoder();
  const entries = [
    ["search/quanta.json", enc.encode(files["quanta.json"])],
    [`search/${b.file}`, b.bytes],
    ["index.html", enc.encode(samplePage(b))],
    ["README.txt", enc.encode(readme(b))],
  ];
  download(new Blob([zip(entries)], { type: "application/zip" }), `${b.name}-search.zip`);
});

function samplePage(b) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Search ${esc(b.name)}</title>
  <script type="module" src="${SITE}/assets/quanta-search.js"></script>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 8vh auto; padding: 0 20px; }
    @media (prefers-color-scheme: dark) { body { background: #0b0d1a; color: #eef0fa; } }
    h1 { font-size: 28px; letter-spacing: -0.02em; }
    p { color: #6b7192; }
  </style>
</head>
<body>
  <h1>Search ${esc(b.name.replace(/[-_]/g, " "))}</h1>
  <p>Instant AI search that runs on your device and keeps working offline.</p>
  <quanta-search src="search/" collection="${esc(b.name)}" placeholder="${esc(placeholderFor(b))}" autofocus></quanta-search>
</body>
</html>
`;
}

function readme(b) {
  return `Your Quanta search: "${b.name}" (${b.entry.records} records)

search/          the search index. Upload this folder to your website.
index.html       a ready-made search page. Open it after uploading.

Host free: GitHub Pages, Netlify Drop, Cloudflare Pages, or any web host.
Add to any page:

  <script type="module" src="${SITE}/assets/quanta-search.js"></script>
  <quanta-search src="search/" collection="${b.name}"></quanta-search>

Update: rebuild in Quanta Studio (${SITE}/studio.html) and replace the files.
Visitors' devices download the new version automatically on their next visit.

Note: opening index.html straight from your disk (file://) won't load the search;
browsers only allow it from a web address. Upload it, or run "npx serve" in this folder.
`;
}

// ---------------------------------------------------------------- projects (IndexedDB)
const DB = "quanta-studio";
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("projects", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const t = db.transaction("projects", mode);
    const out = fn(t.objectStore("projects"));
    t.oncomplete = () => resolve(out?.result);
    t.onerror = () => reject(t.error);
  });
}
async function saveProject(name) {
  try {
    const id = state.projectId ?? (crypto.randomUUID?.() ?? String(Date.now()));
    state.projectId = id;
    await tx("readwrite", (s) =>
      s.put({
        id,
        name,
        source: state.source,
        rows: state.rows,
        map: { ...state.map, text: [...state.map.text] },
        currency: $("#currency").value,
        records: state.built.entry.records,
        bytes: state.built.bytes.length,
        updated: Date.now(),
      }),
    );
    renderProjects();
  } catch {
    // private mode or quota: the build still works, it just isn't remembered
  }
}
async function renderProjects() {
  const list = $("#project-list");
  let items = [];
  try {
    items = (await tx("readonly", (s) => s.getAll())) ?? [];
  } catch {
    items = [];
  }
  items.sort((a, b) => b.updated - a.updated);
  $("#no-projects").hidden = items.length > 0;
  for (const el of $$(".project", list)) el.remove();
  for (const p of items) {
    const row = document.createElement("div");
    row.className = "project card";
    row.innerHTML = `<div class="project-icon" aria-hidden="true">${esc(p.name.slice(0, 1).toUpperCase())}</div>
      <div class="project-info"><strong></strong><span class="muted small"></span></div>
      <button class="btn small-btn" type="button" data-open>Open</button>
      <button class="icon-btn" type="button" data-del aria-label="Delete ${attr(p.name)}" title="Delete">×</button>`;
    row.querySelector("strong").textContent = p.name;
    row.querySelector(".project-info .muted").textContent = `${p.records.toLocaleString()} records · ${fmtBytes(p.bytes)} · ${timeAgo(p.updated)}`;
    row.querySelector("[data-open]").addEventListener("click", () => useRows(p.rows, p.source, p));
    row.querySelector("[data-del]").addEventListener("click", async () => {
      if (!confirm(`Delete “${p.name}” from this browser? Files you already published are not affected.`)) return;
      await tx("readwrite", (s) => s.delete(p.id));
      renderProjects();
    });
    list.append(row);
  }
}

// ---------------------------------------------------------------- helpers
function countUp(el, to, fmt, ms = 900) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return void (el.textContent = fmt(to));
  const t0 = performance.now();
  const tick = (t) => {
    const k = Math.min(1, (t - t0) / ms);
    el.textContent = fmt(to * (1 - (1 - k) ** 3));
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 64);
}
function camel(s) {
  const c = s.replace(/[-_]+(\w)/g, (_, x) => x.toUpperCase()).replace(/^\d/, "_$&");
  return c || "collection";
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const attr = esc;
function fmtBytes(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
function timeAgo(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}
function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/** Minimal ZIP writer (stored, no compression: .qdb files are already dense). */
function zip(entries) {
  const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const enc = new TextEncoder();
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const n = enc.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, n.length, true);
    chunks.push(new Uint8Array(local.buffer), n, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, n.length, true);
    c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), n);
    offset += 30 + n.length + data.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)]);
}

renderProjects();
// "My projects" (header) lands on step 1's project list, also when already inside Studio.
function showProjects() {
  if (location.hash !== "#projects") return;
  go(1);
  requestAnimationFrame(() => $("#projects").scrollIntoView({ block: "start" }));
}
addEventListener("hashchange", showProjects);
showProjects();
// Deep link from the home page: studio.html?sample=products
const sample = new URLSearchParams(location.search).get("sample");
if (sample) $(`[data-sample="${sample}"]`)?.click();
