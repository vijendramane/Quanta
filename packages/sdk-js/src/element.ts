/**
 * `<quanta-search>`: a complete, offline-capable search box in one tag.
 *
 * ```html
 * <script type="module" src="https://cdn.example/quanta/element.js"></script>
 * <quanta-search src="/search/" collection="products" placeholder="Search products"></quanta-search>
 * ```
 *
 * Attributes: `src` (bundle folder or quanta.json URL), `collection` (default: the
 * bundle's first), `placeholder`, `k` (results, default 8), `filter` (JSON),
 * `theme` (`light` | `dark` | `auto`, default auto), `facets` (`off` hides the
 * category chips), `autofocus`. Style with CSS variables such as `--qs-accent`,
 * `--qs-radius`, `--qs-font`, `--qs-bg`, `--qs-ink`.
 *
 * Events: `quanta-ready` (`{ size, version }`), `quanta-results` (`{ query, results, tookMs }`),
 * `quanta-select` (`{ id, metadata }`, cancelable: call `preventDefault()` to stop
 * the link from opening), `quanta-error` (`{ error }`).
 */
import { Quanta } from "./client.js";
import { QuantaError } from "./errors.js";
import type { StaticDisplay, StaticManifest } from "./static.js";
import type { SyncStorage } from "./storage.js";
import type { SyncedCollection } from "./synced.js";
import type { Hit } from "./types.js";

const CSS = `
:host{--qs-accent:#6d5efc;--qs-radius:14px;--qs-font:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
--qs-bg:#fff;--qs-panel:#f6f7fb;--qs-ink:#11142a;--qs-muted:#646a88;--qs-line:#e3e5ef;--qs-mark:rgb(109 94 252/.16);
display:block;font-family:var(--qs-font);color:var(--qs-ink);-webkit-font-smoothing:antialiased;container-type:inline-size}
:host([theme=dark]){--qs-bg:#0d1022;--qs-panel:#12162c;--qs-ink:#eef0fa;--qs-muted:#8f95b2;--qs-line:rgb(255 255 255/.1);--qs-mark:rgb(124 108 255/.3);--qs-accent:#8b7dff}
@media (prefers-color-scheme:dark){:host(:not([theme=light]):not([theme=dark])){--qs-bg:#0d1022;--qs-panel:#12162c;--qs-ink:#eef0fa;--qs-muted:#8f95b2;--qs-line:rgb(255 255 255/.1);--qs-mark:rgb(124 108 255/.3);--qs-accent:#8b7dff}}
*{box-sizing:border-box}
.box{position:relative;display:flex;align-items:center;gap:10px;background:var(--qs-bg);border:1px solid var(--qs-line);border-radius:var(--qs-radius);padding:0 14px;transition:border-color .2s,box-shadow .2s}
.box:focus-within{border-color:var(--qs-accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--qs-accent) 18%,transparent)}
.box svg{flex:none;width:18px;height:18px;color:var(--qs-muted)}
input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:16px;padding:14px 0}
input::placeholder{color:var(--qs-muted)}
input::-webkit-search-cancel-button{display:none}
.clear{border:0;background:transparent;color:var(--qs-muted);cursor:pointer;font-size:18px;line-height:1;padding:4px;border-radius:6px}
.clear:hover{color:var(--qs-ink)}
.status{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin:10px 2px 0;font-size:12.5px;color:var(--qs-muted)}
.dot{width:7px;height:7px;border-radius:50%;background:#9aa0b8;display:inline-block;margin-right:6px;vertical-align:1px}
.dot.ok{background:#22c58b;box-shadow:0 0 0 3px rgb(34 197 139/.18)}.dot.busy{background:var(--qs-accent);animation:p 1s infinite}.dot.bad{background:#ef476f}
@keyframes p{50%{opacity:.35}}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0 0}
.chip{font:inherit;font-size:13px;border:1px solid var(--qs-line);background:var(--qs-bg);color:var(--qs-ink);border-radius:999px;padding:5px 12px;cursor:pointer}
.chip[aria-pressed=true]{background:var(--qs-accent);border-color:var(--qs-accent);color:#fff}
ul{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:8px}
li{display:flex;gap:14px;align-items:flex-start;padding:14px 16px;border:1px solid var(--qs-line);border-radius:var(--qs-radius);background:var(--qs-bg);cursor:pointer;transition:border-color .15s,transform .15s,background .15s;animation:in .25s both}
li[aria-selected=true],li:hover{border-color:color-mix(in srgb,var(--qs-accent) 55%,var(--qs-line));background:var(--qs-panel)}
@keyframes in{from{opacity:0;transform:translateY(4px)}}
li img{width:56px;height:56px;border-radius:10px;object-fit:cover;flex:none;background:var(--qs-panel)}
.main{flex:1;min-width:0}
.t{font-weight:600;font-size:15px;line-height:1.35;display:flex;gap:8px;align-items:baseline;justify-content:space-between}
.t span{overflow:hidden;text-overflow:ellipsis}
.badge{flex:none;font-size:13px;font-weight:600;color:var(--qs-accent)}
.sub{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--qs-muted);margin-top:2px}
.body{font-size:14px;line-height:1.5;color:var(--qs-muted);margin-top:4px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
mark{background:var(--qs-mark);color:inherit;border-radius:3px;padding:0 1px}
.score{flex:none;width:38px;height:4px;border-radius:2px;background:var(--qs-line);margin-top:8px;overflow:hidden}
.score i{display:block;height:100%;background:var(--qs-accent)}
.empty{padding:22px 4px;color:var(--qs-muted);font-size:14px;text-align:center}
.brand{margin-left:auto;color:var(--qs-muted);text-decoration:none}
.brand:hover{color:var(--qs-ink)}
@container (max-width:520px){.chips{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding-bottom:2px}.chips::-webkit-scrollbar{display:none}.chip{flex:none}}
@container (max-width:420px){li{padding:12px}.score{display:none}li img{width:44px;height:44px}}
@media (prefers-reduced-motion:reduce){li{animation:none}.dot.busy{animation:none}}
`;

/** Words not worth highlighting. */
const STOP = new Set("the and for with you your are was what how can from that this have not but all any our out who why when where which into does".split(" "));

const ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';

export class QuantaSearchElement extends HTMLElement {
  static observedAttributes = ["src", "collection", "placeholder", "k", "filter"];

  /** Override `fetch` (tests, previews of unpublished bundles). Set before `src`. */
  fetchImpl?: typeof fetch;
  /** Where the local copy is kept (default IndexedDB). */
  storage?: SyncStorage;

  private root: ShadowRoot;
  private input!: HTMLInputElement;
  private list!: HTMLUListElement;
  private statusEl!: HTMLElement;
  private chipsEl!: HTMLElement;
  private col?: SyncedCollection;
  private display: StaticDisplay = {};
  private facet: { field: string; value: string | null } | null = null;
  private results: Hit[] = [];
  private active = -1;
  private timer?: ReturnType<typeof setTimeout>;
  private loadId = 0;
  private searchId = 0;
  private readyText = "";

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open" });
    this.root.innerHTML = `<style>${CSS}</style>
<div class="box" part="box">${ICON}<input part="input" type="search" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="r"><button class="clear" type="button" aria-label="Clear search" hidden>×</button></div>
<div class="chips" part="chips" hidden></div>
<div class="status" part="status" aria-live="polite"><span><i class="dot busy"></i><span class="st">Loading search…</span></span></div>
<ul id="r" role="listbox" part="results" aria-label="Search results"></ul>`;
    this.input = this.root.querySelector("input")!;
    this.list = this.root.querySelector("ul")!;
    this.statusEl = this.root.querySelector(".status")!;
    this.chipsEl = this.root.querySelector(".chips")!;
    const clear = this.root.querySelector<HTMLButtonElement>(".clear")!;
    this.input.addEventListener("input", () => {
      clear.hidden = !this.input.value;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.search(), 70);
    });
    clear.addEventListener("click", () => {
      this.input.value = "";
      clear.hidden = true;
      this.input.focus();
      void this.search();
    });
    this.input.addEventListener("keydown", (e) => this.onKey(e));
    this.list.addEventListener("click", (e) => {
      const li = (e.target as Element).closest("li");
      if (li) this.choose(Number(li.dataset.i));
    });
  }

  connectedCallback(): void {
    this.input.placeholder = this.getAttribute("placeholder") ?? "Search…";
    if (this.hasAttribute("autofocus")) queueMicrotask(() => this.input.focus());
    if (!this.col) void this.load();
  }

  disconnectedCallback(): void {
    this.col?.close();
    this.col = undefined;
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    if (old === value || !this.isConnected) return;
    if (name === "placeholder") this.input.placeholder = value ?? "Search…";
    else if (name === "src" || name === "collection") void this.load();
    else void this.search();
  }

  /** The synced collection, once loaded. */
  get collection(): SyncedCollection | undefined {
    return this.col;
  }

  /** Current query text. Setting it runs a search. */
  get value(): string {
    return this.input.value;
  }
  set value(v: string) {
    this.input.value = v;
    (this.root.querySelector(".clear") as HTMLElement).hidden = !v;
    void this.search();
  }

  /** Re-check the bundle for a newer version now. */
  async refresh(): Promise<void> {
    await this.col?.sync();
  }

  private status(text: string, state: "ok" | "busy" | "bad"): void {
    this.statusEl.innerHTML = `<span><i class="dot ${state}"></i><span class="st"></span></span>`;
    this.statusEl.querySelector(".st")!.textContent = text;
  }

  private async load(): Promise<void> {
    const src = this.getAttribute("src");
    const id = ++this.loadId;
    this.col?.close();
    this.col = undefined;
    if (!src) {
      this.status("Set the src attribute to a Quanta bundle", "bad");
      return;
    }
    this.status("Loading search…", "busy");
    try {
      const quanta = Quanta.static(src, this.fetchImpl ? { fetch: this.fetchImpl } : {});
      let manifest: StaticManifest | null = null;
      let name = this.getAttribute("collection");
      try {
        manifest = await quanta.manifest();
      } catch (e) {
        // Offline with a saved copy still works when the collection is named.
        if (!name) throw e;
      }
      if (!name) name = Object.keys(manifest!.collections)[0] ?? "";
      if (!name) throw new QuantaError("not_found", "this bundle has no collections");
      const opts: Parameters<typeof quanta.sync>[1] = {};
      if (this.storage) opts.storage = this.storage;
      const col = await quanta.sync(name, opts);
      if (id !== this.loadId) {
        col.close();
        return;
      }
      this.col = col;
      // From the fresh manifest, else as saved with the offline copy.
      this.display = manifest?.collections[name]?.display ?? col.display ?? {};
      col.on("change", () => {
        this.ready();
        void this.search();
      });
      col.on("error", () => this.ready());
      this.buildFacets();
      this.ready();
      this.emit("quanta-ready", { size: col.size, version: col.version });
      if (this.input.value) void this.search();
    } catch (e) {
      if (id !== this.loadId) return;
      const msg = e instanceof Error ? e.message : String(e);
      this.status(navigator.onLine === false ? "Offline, and this search has not been saved on this device yet" : `Search unavailable: ${msg}`, "bad");
      this.emit("quanta-error", { error: e });
    }
  }

  private ready(): void {
    const c = this.col;
    if (!c) return;
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    this.readyText = `${c.size.toLocaleString()} ${c.size === 1 ? "item" : "items"} searchable on this device${offline ? " · offline" : " · works offline"}`;
    this.status(this.readyText, "ok");
  }

  private buildFacets(): void {
    this.facet = null;
    this.chipsEl.hidden = true;
    const field = this.display.subtitle;
    const c = this.col;
    if (!field || !c || this.getAttribute("facets") === "off" || c.size > 20000) return;
    const counts = new Map<string, number>();
    for (const id of c.ids()) {
      const v = c.get(id)?.metadata?.[field];
      if (typeof v === "string" && v) counts.set(v, (counts.get(v) ?? 0) + 1);
      if (counts.size > 12) return;
    }
    if (counts.size < 2) return;
    this.facet = { field, value: null };
    const values = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b));
    this.chipsEl.innerHTML = "";
    for (const v of [null, ...values]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = v ?? "All";
      b.setAttribute("aria-pressed", String(v === null));
      b.addEventListener("click", () => {
        this.facet!.value = v;
        for (const x of Array.from(this.chipsEl.children)) x.setAttribute("aria-pressed", String(x === b));
        void this.search();
      });
      this.chipsEl.append(b);
    }
    this.chipsEl.hidden = false;
  }

  private filter(): Record<string, unknown> | undefined {
    let f: Record<string, unknown> | undefined;
    const raw = this.getAttribute("filter");
    if (raw) {
      try {
        f = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        f = undefined;
      }
    }
    if (this.facet?.value != null) f = { ...f, [this.facet.field]: this.facet.value };
    return f;
  }

  private async search(): Promise<void> {
    const c = this.col;
    const q = this.input.value.trim();
    const id = ++this.searchId;
    if (!c) return;
    if (!q) {
      this.results = [];
      this.render(q);
      if (this.readyText) this.status(this.readyText, "ok");
      return;
    }
    const k = Math.min(50, Math.max(1, Number(this.getAttribute("k")) || 8));
    try {
      const filter = this.filter();
      const r = await c.search(filter ? { text: q, k, filter } : { text: q, k });
      if (id !== this.searchId) return;
      this.results = r.results;
      this.render(q);
      this.status(`${r.results.length ? r.results.length : "No"} result${r.results.length === 1 ? "" : "s"} · ${r.tookMs < 1 ? "<1" : r.tookMs.toFixed(1)} ms on this device`, "ok");
      this.emit("quanta-results", { query: q, results: r.results, tookMs: r.tookMs });
    } catch (e) {
      this.status(`Search failed: ${e instanceof Error ? e.message : String(e)}`, "bad");
      this.emit("quanta-error", { error: e });
    }
  }

  private render(q: string): void {
    this.active = -1;
    this.list.innerHTML = "";
    this.input.setAttribute("aria-expanded", String(this.results.length > 0));
    this.input.removeAttribute("aria-activedescendant");
    if (q && !this.results.length) {
      const li = document.createElement("div");
      li.className = "empty";
      li.textContent = "Nothing matches. Try other words.";
      this.list.append(li);
      return;
    }
    const d = this.display;
    const words = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !STOP.has(w));
    const top = this.results[0]?.score ?? 1;
    this.results.forEach((h, i) => {
      const m = (h.metadata ?? {}) as Record<string, unknown>;
      const li = document.createElement("li");
      li.id = `o${i}`;
      li.dataset.i = String(i);
      li.setAttribute("role", "option");
      li.setAttribute("part", "result");
      li.style.animationDelay = `${Math.min(i, 8) * 25}ms`;
      const title = str(d.title ? m[d.title] : undefined) ?? firstText(m) ?? h.id;
      const body = str(d.body ? m[d.body] : undefined);
      const sub = str(d.subtitle ? m[d.subtitle] : undefined);
      const badge = d.badge ? m[d.badge] : undefined;
      const img = str(d.image ? m[d.image] : undefined);
      let html = "";
      if (img && /^(https?:|\/|\.)/.test(img)) html += `<img alt="" loading="lazy" src="${attr(img)}">`;
      html += `<div class="main"><div class="t"><span>${hl(title, words)}</span>${
        badge !== undefined && badge !== "" ? `<b class="badge">${esc(fmtBadge(d.badge!, badge))}</b>` : ""
      }</div>`;
      if (sub) html += `<div class="sub">${esc(sub)}</div>`;
      if (body) html += `<div class="body">${hl(body, words)}</div>`;
      html += `</div>`;
      if (typeof h.score === "number") {
        const pct = Math.max(8, Math.min(100, Math.round((h.score / (top || 1)) * 100)));
        html += `<div class="score" title="Match ${Math.round(h.score * 100)}%"><i style="width:${pct}%"></i></div>`;
      }
      li.innerHTML = html;
      this.list.append(li);
    });
  }

  private onKey(e: KeyboardEvent): void {
    const n = this.results.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!n) return;
      e.preventDefault();
      this.active = (this.active + (e.key === "ArrowDown" ? 1 : n - 1) + (this.active < 0 && e.key === "ArrowUp" ? 1 : 0)) % n;
      Array.from(this.list.children).forEach((li, i) => li.setAttribute("aria-selected", String(i === this.active)));
      this.input.setAttribute("aria-activedescendant", `o${this.active}`);
      this.list.children[this.active]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (n) this.choose(this.active < 0 ? 0 : this.active);
    } else if (e.key === "Escape" && this.input.value) {
      this.value = "";
    }
  }

  private choose(i: number): void {
    const h = this.results[i];
    if (!h) return;
    const ok = this.emit("quanta-select", { id: h.id, metadata: h.metadata ?? null, score: h.score }, true);
    const url = this.display.url ? str((h.metadata as Record<string, unknown> | null)?.[this.display.url]) : undefined;
    if (ok && url && /^(https?:|\/|\.|#)/.test(url)) location.assign(url);
  }

  private emit(type: string, detail: unknown, cancelable = false): boolean {
    return this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true, cancelable }));
  }
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  return Array.isArray(v) ? v.join(", ") : String(v);
}
function firstText(m: Record<string, unknown>): string | undefined {
  for (const v of Object.values(m)) if (typeof v === "string" && v.trim() && v.length < 140) return v;
  return undefined;
}
function fmtBadge(field: string, v: unknown): string {
  if (typeof v === "number" && /price|cost|amount/i.test(field)) {
    return v.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: v % 1 ? 2 : 0 });
  }
  return String(v);
}
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
function attr(s: string): string {
  return esc(s);
}
/** Escape, then wrap query words in <mark>. */
function hl(text: string, words: string[]): string {
  const t = text.length > 400 ? text.slice(0, 400) + "…" : text;
  if (!words.length) return esc(t);
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  return t
    .split(re)
    .map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)))
    .join("");
}

if (typeof customElements !== "undefined" && !customElements.get("quanta-search")) {
  customElements.define("quanta-search", QuantaSearchElement);
}

declare global {
  interface HTMLElementTagNameMap {
    "quanta-search": QuantaSearchElement;
  }
}
