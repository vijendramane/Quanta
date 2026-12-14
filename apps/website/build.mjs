// Builds the Quanta website into ./dist: marketing pages, docs (Markdown), the live demo.
//
// Every URL comes from site.config.json and can be overridden with environment variables,
// so the same source deploys to GitHub Pages, your own domain, or a preview:
//   SITE_URL, SITE_BASE, CONSOLE_URL, API_URL, GITHUB_URL, CONTACT_EMAIL
//
//   node build.mjs            build
//   node build.mjs --serve    build and serve on http://localhost:4321 (PORT to change)
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { Marked } from "marked";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = join(HERE, "../..");
const OUT = join(HERE, "dist");
const file = JSON.parse(await readFile(join(HERE, "site.config.json"), "utf8"));
const env = process.env;
const cfg = {
  ...file,
  siteUrl: (env.SITE_URL ?? file.siteUrl).replace(/\/+$/, ""),
  base: normalizeBase(env.SITE_BASE ?? file.base),
  consoleUrl: (env.CONSOLE_URL ?? file.consoleUrl).replace(/\/+$/, ""),
  apiUrl: (env.API_URL ?? file.apiUrl).replace(/\/+$/, ""),
  githubUrl: env.GITHUB_URL ?? file.githubUrl,
  owner: env.SITE_OWNER ?? file.owner,
  ownerUrl: env.SITE_OWNER_URL ?? file.ownerUrl,
  contactEmail: env.CONTACT_EMAIL ?? file.contactEmail,
};
const pricing = JSON.parse(await readFile(join(HERE, "src/data/pricing.json"), "utf8"));
const version = JSON.parse(await readFile(join(ROOT, "packages/sdk-js/package.json"), "utf8")).version;

function normalizeBase(b) {
  b = b.trim() || "/";
  if (!b.startsWith("/")) b = "/" + b;
  if (!b.endsWith("/")) b += "/";
  return b;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Plain {{name}} values: configuration plus a few computed ones. */
const plainVars = {
  ...cfg,
  // With no live console configured, the buttons open the Get started page instead of a dead link.
  signupUrl: cfg.consoleUrl ? `${cfg.consoleUrl}/signup` : `${cfg.base}get-started.html`,
  loginUrl: cfg.consoleUrl ? `${cfg.consoleUrl}/login` : `${cfg.base}get-started.html#sign-in`,
  consoleHost: cfg.consoleUrl ? new URL(cfg.consoleUrl).host : "",
  version,
  year: String(new Date().getUTCFullYear()),
  contactLine: cfg.contactEmail
    ? `<a href="mailto:${esc(cfg.contactEmail)}">${esc(cfg.contactEmail)}</a>`
    : `<a href="${esc(cfg.githubUrl)}/issues">GitHub issues</a>`,
};
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in v ? String(v[k]) : m));

/** Replace {{name}} placeholders, including the generated pricing blocks. */
function vars(html) {
  return fill(html, {
    ...plainVars,
    pricingCards: pricingCards(),
    pricingFaq: pricing.faq
      .map((q) => `<details><summary>${esc(q.q)}</summary><p>${fill(q.a, plainVars)}</p></details>`)
      .join("\n"),
  });
}

function pricingCards() {
  return pricing.plans
    .map(
      (p) => `<article class="plan${p.highlight ? " highlight" : ""}">
  ${p.badge ? `<span class="plan-badge">${esc(p.badge)}</span>` : ""}
  <h3>${esc(p.name)}</h3>
  <p class="plan-for">${esc(p.for)}</p>
  <div class="plan-price"><span class="amount">${esc(p.price)}</span>${p.period ? `<span class="period">${esc(p.period)}</span>` : ""}</div>
  <a class="btn ${p.highlight ? "primary" : ""} block" href="${esc(fill(p.ctaHref, plainVars))}">${esc(p.cta)}</a>
  <ul class="checks">${p.features.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>
</article>`,
    )
    .join("\n");
}

// ---------------------------------------------------------------- layout
const NAV = [
  ["Product", "index.html#how"],
  ["Use cases", "use-cases.html"],
  ["Demo", "demo.html"],
  ["Pricing", "pricing.html"],
  ["Docs", "docs/"],
];

function layout({ title, description, body, path, extraHead = "" }) {
  const b = cfg.base;
  const full = title === cfg.name ? `${cfg.name} · ${cfg.tagline}` : `${title} · ${cfg.name}`;
  const url = `${cfg.siteUrl}/${path === "index.html" ? "" : path}`;
  const nav = NAV.map(([label, href]) => {
    const active = !href.includes("#") && path.startsWith(href) ? ' aria-current="page"' : "";
    return `<a href="${b}${href}"${active}>${label}</a>`;
  }).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(full)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(full)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(cfg.siteUrl)}/assets/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#4f46e5">
<meta name="quanta-console" content="${esc(cfg.consoleUrl)}">
<link rel="icon" href="${b}assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${b}assets/apple-touch-icon.png">
<link rel="manifest" href="${b}manifest.webmanifest">
<link rel="stylesheet" href="${b}assets/site.css?v=${version}">
<script>document.documentElement.classList.add("js");document.documentElement.dataset.theme=localStorage.getItem("quanta.site.theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light")</script>
${extraHead}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap header-row">
    <a class="logo" href="${b}"><img src="${b}assets/icon.svg" alt="" width="30" height="30"> Quanta</a>
    <nav class="main-nav" id="main-nav" aria-label="Main">${nav}</nav>
    <div class="header-actions">
      <button class="icon-btn theme-toggle" type="button" aria-label="Switch light or dark theme">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg>
      </button>
      <a class="btn ghost hide-sm" href="{{loginUrl}}">Sign in</a>
      <a class="btn primary" href="{{signupUrl}}">Start free</a>
      <button class="icon-btn menu-toggle" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="main-nav">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M4 7h16M4 12h16M4 17h16"/></svg>
      </button>
    </div>
  </div>
</header>
<main id="main">
${body}
</main>
<footer class="site-footer">
  <div class="wrap footer-grid">
    <div>
      <a class="logo" href="${b}"><img src="${b}assets/icon.svg" alt="" width="26" height="26"> Quanta</a>
      <p class="muted">Semantic search for apps: synced to every device, fast offline, private by design.</p>
      <p class="muted small">Open source under MIT or Apache-2.0.</p>
    </div>
    <div><h4>Product</h4><a href="${b}index.html#how">How it works</a><a href="${b}use-cases.html">Use cases</a><a href="${b}demo.html">Live demo</a><a href="${b}pricing.html">Pricing</a></div>
    <div><h4>Developers</h4><a href="${b}docs/">Documentation</a><a href="${b}docs/javascript-sdk.html">JavaScript SDK</a><a href="${b}docs/rest-api.html">REST API</a><a href="${b}docs/self-hosting.html">Self-hosting</a><a href="{{githubUrl}}">GitHub</a></div>
    <div><h4>Company</h4><a href="${b}privacy.html">Privacy</a><a href="${b}terms.html">Terms</a><a href="${b}security.html">Security</a><span class="muted small">Contact: {{contactLine}}</span></div>
  </div>
  <div class="wrap footer-bottom">
    <span class="muted small">© {{year}} {{owner}}. All rights reserved. · v{{version}}</span>
    <span class="owner-credit">Created and owned by <a href="{{ownerUrl}}">{{owner}}</a></span>
  </div>
</footer>
<script src="${b}assets/site.js?v=${version}" defer></script>
</body>
</html>`;
}

// ---------------------------------------------------------------- pages
function parsePage(src) {
  const m = src.match(/^<!--([\s\S]*?)-->\s*/);
  const meta = {};
  if (m) {
    for (const line of m[1].split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return { meta, body: m ? src.slice(m[0].length) : src };
}

async function writeOut(rel, html) {
  const p = join(OUT, rel);
  await mkdir(join(p, ".."), { recursive: true });
  await writeFile(p, html);
}

// ---------------------------------------------------------------- docs
function slugify(s) {
  return s.toLowerCase().replace(/<[^>]+>/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

async function buildDocs() {
  const dir = join(HERE, "src/docs");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const docs = [];
  for (const f of files) {
    const raw = await readFile(join(dir, f), "utf8");
    const fm = raw.match(/^---\n([\s\S]*?)\n---\n/);
    const meta = {};
    for (const line of (fm?.[1] ?? "").split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    const slug = f.replace(/^\d+-/, "").replace(/\.md$/, "");
    docs.push({ slug, file: slug === "index" ? "docs/index.html" : `docs/${slug}.html`, md: fm ? raw.slice(fm[0].length) : raw, ...meta });
  }
  const groups = [...new Set(docs.map((d) => d.group))];
  for (const d of docs) {
    const toc = [];
    const marked = new Marked({
      gfm: true,
      renderer: {
        heading({ tokens, depth }) {
          const text = this.parser.parseInline(tokens);
          const id = slugify(text);
          if (depth === 2 || depth === 3) toc.push({ id, text, depth });
          return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${text}</h${depth}>\n`;
        },
        code({ text, lang }) {
          return `<div class="codeblock"><button class="copy" type="button">Copy</button><pre><code class="lang-${esc(lang ?? "")}">${esc(text)}</code></pre></div>\n`;
        },
        link({ href, title, tokens }) {
          const text = this.parser.parseInline(tokens);
          const ext = /^https?:/.test(href);
          return `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ""}${ext ? ' rel="noopener"' : ""}>${text}</a>`;
        },
      },
    });
    const html = marked
      .parse(vars(d.md))
      .replace(/<table>/g, '<div class="table-wrap"><table>')
      .replace(/<\/table>/g, "</table></div>");
    const side = groups
      .map(
        (g) =>
          `<div class="docs-group"><h4>${esc(g)}</h4>${docs
            .filter((x) => x.group === g)
            .map((x) => `<a href="${cfg.base}${x.file}"${x === d ? ' aria-current="page"' : ""}>${esc(x.nav ?? x.title)}</a>`)
            .join("")}</div>`,
      )
      .join("");
    const i = docs.indexOf(d);
    const prev = docs[i - 1];
    const next = docs[i + 1];
    const pager = `<nav class="pager">${prev ? `<a href="${cfg.base}${prev.file}"><span class="muted small">Previous</span>${esc(prev.title)}</a>` : "<span></span>"}${next ? `<a class="next" href="${cfg.base}${next.file}"><span class="muted small">Next</span>${esc(next.title)}</a>` : ""}</nav>`;
    const body = `<div class="wrap docs">
  <aside class="docs-nav" aria-label="Documentation">
    <button class="btn block docs-nav-toggle" type="button" aria-expanded="false">Documentation menu</button>
    <div class="docs-nav-inner">${side}</div>
  </aside>
  <article class="prose">
    <p class="eyebrow">${esc(d.group)}</p>
    <h1>${esc(d.title)}</h1>
    ${d.description ? `<p class="lead">${esc(d.description)}</p>` : ""}
    ${html}
    <p class="edit muted small"><a href="${cfg.githubUrl}/blob/main/apps/website/src/docs/${files[i]}">Edit this page on GitHub</a></p>
    ${pager}
  </article>
  <aside class="docs-toc" aria-label="On this page">${toc.length > 1 ? `<h4>On this page</h4>${toc.map((t) => `<a class="d${t.depth}" href="#${t.id}">${t.text}</a>`).join("")}` : ""}</aside>
</div>`;
    await writeOut(d.file, vars(layout({ title: d.title, description: d.description ?? d.title, body, path: d.file })));
  }
  return docs.map((d) => d.file);
}

function csvToObjects(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length === head.length).map((r) =>
    Object.fromEntries(head.map((h, i) => {
      const v = r[i];
      return [h, v === "true" ? true : v === "false" ? false : v !== "" && !isNaN(Number(v)) && h !== "id" ? Number(v) : v];
    })),
  );
}

// ---------------------------------------------------------------- main
async function build() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await cp(join(HERE, "src/assets"), join(OUT, "assets"), { recursive: true });

  // The live demo runs the real engine: copy the WebAssembly build of Quanta.
  const wasm = join(ROOT, "packages/sdk-js/wasm");
  if (!existsSync(join(wasm, "quanta_wasm_bg.wasm"))) throw new Error("run scripts/build-wasm.sh first (needed for the live demo)");
  await mkdir(join(OUT, "assets/engine"), { recursive: true });
  for (const f of ["quanta_wasm.js", "quanta_wasm_bg.wasm"]) await cp(join(wasm, f), join(OUT, "assets/engine", f));

  // The engine lab (benchmarks of HNSW/PQ settings in the browser), published at /lab/.
  if (existsSync(join(ROOT, "web/pkg/quanta_wasm_bg.wasm"))) await cp(join(ROOT, "web"), join(OUT, "lab"), { recursive: true });

  // Demo catalogue: the same sample CSV the docs use, as JSON.
  await writeOut("assets/demo-products.json", JSON.stringify(csvToObjects(await readFile(join(ROOT, "examples/data/products.csv"), "utf8"))));

  const pages = [];
  for (const f of (await readdir(join(HERE, "src/pages"))).filter((x) => x.endsWith(".html"))) {
    const { meta, body } = parsePage(await readFile(join(HERE, "src/pages", f), "utf8"));
    const extraHead = meta.script ? `<script type="module" src="${cfg.base}assets/${meta.script}?v=${version}"></script>` : "";
    await writeOut(f, vars(layout({ title: meta.title ?? cfg.name, description: meta.description ?? cfg.tagline, body, path: f, extraHead })));
    if (f !== "404.html") pages.push(f);
  }
  const docs = await buildDocs();

  const today = new Date().toISOString().slice(0, 10);
  const urls = [...pages, ...docs].map((p) => `  <url><loc>${cfg.siteUrl}/${p === "index.html" ? "" : p.replace(/index\.html$/, "")}</loc><lastmod>${today}</lastmod></url>`);
  await writeOut("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
  await writeOut("robots.txt", `User-agent: *\nAllow: /\nSitemap: ${cfg.siteUrl}/sitemap.xml\n`);
  await writeOut(
    "manifest.webmanifest",
    JSON.stringify(
      {
        name: "Quanta",
        short_name: "Quanta",
        start_url: cfg.base,
        scope: cfg.base,
        display: "standalone",
        background_color: "#ffffff",
        theme_color: "#4f46e5",
        icons: [
          { src: `${cfg.base}assets/icon.svg`, sizes: "any", type: "image/svg+xml" },
          { src: `${cfg.base}assets/icon-192.png`, sizes: "192x192", type: "image/png" },
          { src: `${cfg.base}assets/icon-512.png`, sizes: "512x512", type: "image/png" },
        ],
      },
      null,
      2,
    ),
  );
  await writeFile(join(OUT, ".nojekyll"), "");
  console.log(`built ${pages.length} pages + ${docs.length} docs into dist/ (base ${cfg.base})`);
}

if (!process.argv.includes("--no-build")) await build();

if (process.argv.includes("--serve")) {
  const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".xml": "application/xml", ".txt": "text/plain", ".webmanifest": "application/manifest+json", ".csv": "text/csv" };
  const port = Number(env.PORT ?? 4321);
  createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (!p.startsWith(cfg.base)) {
      res.writeHead(302, { location: cfg.base }).end();
      return;
    }
    p = p.slice(cfg.base.length);
    if (p === "" || p.endsWith("/")) p += "index.html";
    const f = normalize(join(OUT, p));
    if (!f.startsWith(OUT)) return res.writeHead(403).end();
    try {
      const body = await readFile(f);
      res.writeHead(200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/html" }).end(await readFile(join(OUT, "404.html")));
    }
  }).listen(port, () => console.log(`serving http://localhost:${port}${cfg.base}`));
}
