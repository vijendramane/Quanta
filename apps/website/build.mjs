// Builds the Quanta website into ./dist: marketing pages, docs (Markdown), the live demo.
//
// Source layout (everything is modular):
//   src/pages/*.html       one file per page; a comment header sets title, description, script, bg
//   src/partials/**.html   reusable blocks, included with {{> name}} (header, footer, home sections)
//   src/styles/*.css       stylesheet modules, joined in order into assets/site.css
//   src/data/*.json        pricing, help center, changelog: content kept out of the markup
//   src/docs/*.md          documentation pages
//   src/assets/            fonts, images, video, scripts (assets/js/*.js are ES modules)
//
// Every URL comes from site.config.json and can be overridden with environment variables,
// so the same source deploys to GitHub Pages, your own domain, or a preview:
//   SITE_URL, SITE_BASE, CONSOLE_URL, API_URL, GITHUB_URL, CONTACT_EMAIL
//
//   node build.mjs            build
//   node build.mjs --serve    build and serve on http://localhost:4321 (PORT to change)
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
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
const readJson = async (name) => JSON.parse(await readFile(join(HERE, "src/data", name), "utf8"));
const pricing = await readJson("pricing.json");
const help = await readJson("help.json");
const changelog = await readJson("changelog.json");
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
  // With no live console configured, "Start free" opens Quanta Studio, which needs no server or account.
  signupUrl: cfg.consoleUrl ? `${cfg.consoleUrl}/signup` : `${cfg.base}studio.html`,
  loginUrl: cfg.consoleUrl ? `${cfg.consoleUrl}/login` : `${cfg.base}studio.html#projects`,
  loginLabel: cfg.consoleUrl ? "Sign in" : "My projects",
  consoleHost: cfg.consoleUrl ? new URL(cfg.consoleUrl).host : "",
  ownerInitial: (cfg.owner || cfg.name).trim().charAt(0).toUpperCase(),
  version,
  sdkUrl: `${cfg.siteUrl}/assets/sdk/quanta-search-${version}.tgz`,
  year: String(new Date().getUTCFullYear()),
  contactLine: cfg.contactEmail
    ? `<a href="mailto:${esc(cfg.contactEmail)}">${esc(cfg.contactEmail)}</a>`
    : `<a href="${esc(cfg.githubUrl)}/issues">GitHub issues</a>`,
};
const fill = (s, v) => s.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in v ? String(v[k]) : m));

// ---------------------------------------------------------------- partials
// {{> name}} inserts src/partials/name.html (folders allowed: {{> home/hero}}). Partials can include others.
const partials = new Map();
async function loadPartials(dir = join(HERE, "src/partials"), prefix = "") {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) await loadPartials(join(dir, e.name), `${prefix}${e.name}/`);
    else if (e.name.endsWith(".html")) partials.set(prefix + e.name.slice(0, -5), await readFile(join(dir, e.name), "utf8"));
  }
}
await loadPartials();
function include(html, depth = 0) {
  if (depth > 8) throw new Error("partials nest too deeply (a partial includes itself?)");
  return html.replace(/\{\{>\s*([\w/-]+)\s*\}\}/g, (_, name) => {
    if (!partials.has(name)) throw new Error(`unknown partial {{> ${name}}}`);
    return include(partials.get(name), depth + 1);
  });
}

const details = (items) =>
  items.map((q) => `<details${q.tags ? ` data-tags="${esc(q.tags)}"` : ""}><summary>${esc(q.q)}</summary><p>${fill(q.a, plainVars)}</p></details>`).join("\n");

/** Replace {{> partials}} and {{name}} placeholders, including the generated blocks. */
function vars(html) {
  return fill(include(html), {
    ...plainVars,
    pricingCards: pricingCards(),
    pricingFaq: details(pricing.faq),
    homeFaq: details(help.faq.filter((q) => q.home)),
    helpCategories: helpCategories(),
    helpFaq: helpFaq(),
    changelog: changelogHtml(),
  });
}

function helpCategories() {
  return help.categories
    .map(
      (c) => `<a class="card spot help-cat reveal" href="#${esc(c.id)}">
  <span class="feature-icon" aria-hidden="true">${c.icon}</span>
  <h3>${esc(c.title)}</h3><p>${esc(c.text)}</p>
  <span class="small muted">${help.faq.filter((q) => q.cat === c.id).length} answers →</span>
</a>`,
    )
    .join("\n");
}

function helpFaq() {
  return help.categories
    .map((c) => {
      const qs = help.faq.filter((q) => q.cat === c.id);
      return `<section class="help-group" id="${esc(c.id)}" data-group>
  <h2>${esc(c.title)}</h2>
  <div class="faq">${details(qs.map((q) => ({ ...q, tags: `${c.title} ${q.tags ?? ""}` })))}</div>
</section>`;
    })
    .join("\n");
}

function changelogHtml() {
  return changelog
    .map(
      (r) => `<article class="release reveal" id="${esc(r.id)}">
  <div class="release-meta"><time datetime="${esc(r.date)}">${esc(new Date(r.date + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }))}</time><span class="tag">${esc(r.tag)}</span></div>
  <div class="release-body card">
    <h2>${esc(r.title)}</h2>
    <p>${esc(r.summary)}</p>
    <ul class="checks">${r.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>
  </div>
</article>`,
    )
    .join("\n");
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
// Header and footer live in src/partials. Links there carry data-nav="<path prefix>"; the one that
// matches the current page is marked aria-current="page".
function markCurrent(html, path) {
  return html.replace(/\sdata-nav="([^"]*)"/g, (_, prefix) => (prefix && path.startsWith(prefix) ? ' aria-current="page"' : ""));
}

function layout({ title, description, body, path, extraHead = "", bg = "calm" }) {
  const b = cfg.base;
  const full = title === cfg.name ? `${cfg.name} · ${cfg.tagline}` : `${title} · ${cfg.name}`;
  const url = `${cfg.siteUrl}/${path === "index.html" ? "" : path}`;
  return `<!doctype html>
<html lang="en" data-bg="${esc(bg)}">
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
<meta name="theme-color" content="#05060e">
<meta name="quanta-console" content="${esc(cfg.consoleUrl)}">
<link rel="icon" href="${b}assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${b}assets/apple-touch-icon.png">
<link rel="manifest" href="${b}manifest.webmanifest">
<link rel="preload" href="${b}assets/fonts/inter-var-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${b}assets/site.css?v=${version}">
<script>document.documentElement.classList.add("js");document.documentElement.dataset.theme=localStorage.getItem("quanta.site.theme")||"dark"</script>
<script type="module" src="${b}assets/js/background.js?v=${version}"></script>
${extraHead}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="bg" aria-hidden="true"><canvas id="bg-gl"></canvas><div class="bg-grid"></div><div class="bg-grain"></div></div>
${markCurrent(partials.get("header"), path)}
<main id="main">
${body}
</main>
${partials.get("footer")}
<script src="${b}assets/js/site.js?v=${version}" defer></script>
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
    await writeOut(d.file, vars(layout({ title: d.title, description: d.description ?? d.title, body, path: d.file, bg: "quiet" })));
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

/** A module with unbalanced braces would silently break the rules after it in the bundle. */
function checkCss(name, text) {
  let depth = 0;
  for (const ch of text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"(?:[^"\\]|\\.)*"/g, '""')) {
    if (ch === "{") depth++;
    else if (ch === "}" && --depth < 0) throw new Error(`src/styles/${name}: unexpected "}"`);
  }
  if (depth !== 0) throw new Error(`src/styles/${name}: ${depth} unclosed "{"`);
}

// ---------------------------------------------------------------- main
async function build() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await cp(join(HERE, "src/assets"), join(OUT, "assets"), { recursive: true });

  // Stylesheet modules, joined in file-name order.
  const styles = (await readdir(join(HERE, "src/styles"))).filter((f) => f.endsWith(".css")).sort();
  const css = await Promise.all(
    styles.map(async (f) => {
      const text = await readFile(join(HERE, "src/styles", f), "utf8");
      checkCss(f, text);
      return `/* ---- ${f} */\n${text}`;
    }),
  );
  await writeOut("assets/site.css", `/* Quanta website. Built from src/styles/*.css; edit those files. */\n${css.join("\n")}`);

  // The live demo runs the real engine: copy the WebAssembly build of Quanta.
  const wasm = join(ROOT, "packages/sdk-js/wasm");
  if (!existsSync(join(wasm, "quanta_wasm_bg.wasm"))) throw new Error("run scripts/build-wasm.sh first (needed for the live demo)");
  await mkdir(join(OUT, "assets/engine"), { recursive: true });
  for (const f of ["quanta_wasm.js", "quanta_wasm_bg.wasm"]) await cp(join(wasm, f), join(OUT, "assets/engine", f));

  // The SDK in the browser: Quanta Studio, <quanta-search> and the static-bundle docs use it.
  const sdk = join(ROOT, "packages/sdk-js");
  if (!existsSync(join(sdk, "dist/element.js"))) throw new Error("build the SDK first: (cd packages/sdk-js && npm ci && npm run build)");
  await mkdir(join(OUT, "assets/sdk/dist"), { recursive: true });
  await mkdir(join(OUT, "assets/sdk/wasm"), { recursive: true });
  for (const f of await readdir(join(sdk, "dist"))) {
    if (f.endsWith(".js") && f !== "node.js") await cp(join(sdk, "dist", f), join(OUT, "assets/sdk/dist", f));
  }
  for (const f of ["quanta_wasm.js", "quanta_wasm_bg.wasm"]) await cp(join(wasm, f), join(OUT, "assets/sdk/wasm", f));
  // The npm package itself: `npm install <this URL>` works without the npm registry.
  execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", join(OUT, "assets/sdk")], { cwd: sdk, shell: process.platform === "win32" });
  // One short URL for the drop-in component.
  await writeOut("assets/quanta-search.js", `// <quanta-search>: drop-in offline search. Docs: ${cfg.siteUrl}/docs/embed.html\nimport "./sdk/dist/element.js";\n`);
  // A live sample bundle, so every snippet on the site works as written.
  const { buildCollection, writeStaticBundle } = await import(pathToFileURL(join(sdk, "dist/node.js")).href);
  const catalogue = csvToObjects(await readFile(join(ROOT, "examples/data/products.csv"), "utf8"));
  const sample = await buildCollection("products", catalogue, {
    text: (r) => `${r.name}. ${r.description}`,
    display: { title: "name", body: "description", subtitle: "category", badge: "price", currency: "USD" },
    description: "Sample outdoor-shop catalogue",
  });
  await writeStaticBundle(join(OUT, "assets/bundles/demo"), [sample], { name: "Quanta sample" });
  // Studio sample: this site's own help center as rows.
  const topics = Object.fromEntries(help.categories.map((c) => [c.id, c.title]));
  await writeOut(
    "assets/samples/faq.json",
    JSON.stringify(help.faq.map((f, i) => ({ id: `faq-${i + 1}`, question: f.q, answer: f.a, topic: topics[f.cat] ?? f.cat, url: `${cfg.base}help.html#${f.cat}` }))),
  );

  // The engine lab (benchmarks of HNSW/PQ settings in the browser), published at /lab/.
  if (existsSync(join(ROOT, "web/pkg/quanta_wasm_bg.wasm"))) await cp(join(ROOT, "web"), join(OUT, "lab"), { recursive: true });

  // Demo catalogue: the same sample CSV the docs use, as JSON.
  await writeOut("assets/demo-products.json", JSON.stringify(csvToObjects(await readFile(join(ROOT, "examples/data/products.csv"), "utf8"))));

  const pages = [];
  for (const f of (await readdir(join(HERE, "src/pages"))).filter((x) => x.endsWith(".html"))) {
    const { meta, body } = parsePage(await readFile(join(HERE, "src/pages", f), "utf8"));
    const extraHead = meta.script ? `<script type="module" src="${cfg.base}assets/${meta.script}?v=${version}"></script>` : "";
    await writeOut(f, vars(layout({ title: meta.title ?? cfg.name, description: meta.description ?? cfg.tagline, body, path: f, extraHead, bg: meta.bg })));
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
        background_color: "#05060e",
        theme_color: "#05060e",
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
  const TYPES = { ".woff2": "font/woff2", ".mp4": "video/mp4", ".webm": "video/webm", ".jpg": "image/jpeg", ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".xml": "application/xml", ".txt": "text/plain", ".webmanifest": "application/manifest+json", ".csv": "text/csv" };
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
      const type = TYPES[extname(f)] ?? "application/octet-stream";
      // Byte ranges, so video seeks and streams like it does on GitHub Pages.
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      if (range) {
        const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
        if (start >= body.length || start > end) return res.writeHead(416, { "content-range": `bytes */${body.length}` }).end();
        res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${body.length}`, "content-length": end - start + 1 }).end(body.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": body.length }).end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/html" }).end(await readFile(join(OUT, "404.html")));
    }
  }).listen(port, () => console.log(`serving http://localhost:${port}${cfg.base}`));
}
