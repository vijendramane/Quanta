// Website checks: every internal link and anchor resolves, no unfilled placeholders, every page
// loads in a real browser without errors or horizontal overflow on a phone, and the live demo
// searches with the real WebAssembly engine without network requests.
//
//   npm test                     (builds first)
//   SCREENSHOTS=1 npm test       also writes docs/screenshots/website-*.png

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { createServer } from "node:net";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const HERE = new URL("..", import.meta.url).pathname;
const DIST = join(HERE, "dist");
const BASE = "/Quanta/";
const SHOTS = process.env.SCREENSHOTS ? join(HERE, "../../docs/screenshots") : null;

function htmlFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? htmlFiles(join(dir, e.name)) : e.name.endsWith(".html") ? [join(dir, e.name)] : [],
  );
}

const ids = new Map();
function idsOf(file) {
  if (!ids.has(file)) {
    const html = readFileSync(file, "utf8");
    ids.set(file, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
  }
  return ids.get(file);
}

test("all pages are built, with no unfilled placeholders", () => {
  const pages = htmlFiles(DIST).map((f) => relative(DIST, f)).sort();
  for (const p of ["index.html", "use-cases.html", "pricing.html", "demo.html", "privacy.html", "terms.html", "security.html", "404.html", "docs/index.html", "docs/quickstart.html", "docs/how-it-works.html", "docs/self-hosting.html", "docs/configuration.html"]) {
    assert.ok(pages.includes(p), `${p} is built`);
  }
  // The engine lab (lab/) is a standalone page copied as is.
  for (const f of htmlFiles(DIST).filter((x) => !relative(DIST, x).startsWith("lab/"))) {
    const html = readFileSync(f, "utf8");
    assert.doesNotMatch(html, /\{\{\w+\}\}/, `${relative(DIST, f)} has an unfilled placeholder`);
    assert.match(html, /<title>[^<]+<\/title>/);
    assert.match(html, /<meta name="description" content="[^"]{20,}"/, `${relative(DIST, f)} has a description`);
  }
  for (const f of ["lab/index.html", "sitemap.xml", "robots.txt", "manifest.webmanifest", "assets/og.png", "assets/engine/quanta_wasm_bg.wasm", "assets/demo-products.json"]) {
    assert.ok(existsSync(join(DIST, f)), `${f} exists`);
  }
});

test("every internal link and anchor resolves", () => {
  const broken = [];
  for (const f of htmlFiles(DIST)) {
    const html = readFileSync(f, "utf8").replace(/<pre[\s\S]*?<\/pre>/g, "");
    for (const [, url] of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
      if (/^(https?:|mailto:|data:|javascript:)/.test(url)) continue;
      const [pathPart, hash] = url.split("#");
      let target;
      if (pathPart === "") target = f;
      else if (pathPart.startsWith(BASE)) target = join(DIST, pathPart.slice(BASE.length).split("?")[0]);
      else if (pathPart.startsWith("/")) {
        broken.push(`${relative(DIST, f)}: ${url} (absolute path outside the site base)`);
        continue;
      } else target = join(dirname(f), pathPart.split("?")[0]);
      if (target.endsWith("/")) target = join(target, "index.html");
      if (!existsSync(target)) {
        broken.push(`${relative(DIST, f)}: ${url}`);
        continue;
      }
      if (hash && target.endsWith(".html") && !idsOf(target).has(hash)) {
        broken.push(`${relative(DIST, f)}: ${url} (missing #${hash})`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

// ---------------------------------------------------------------- browser checks
let server, browser, origin;

async function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

before(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(HERE, "build.mjs"), "--serve", "--no-build"], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${origin}${BASE}`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await browser?.close();
  server?.kill();
});

async function open(path, { mobile = false, theme } = {}) {
  const context = await browser.newContext(
    mobile
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true }
      : { viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 },
  );
  if (theme) await context.addInitScript((t) => localStorage.setItem("quanta.site.theme", t), theme);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("requestfailed", (r) => {
    if (r.url().startsWith(origin)) errors.push(`failed: ${r.url()}`);
  });
  page.on("response", (r) => {
    if (r.url().startsWith(origin) && r.status() >= 400 && !path.includes("missing")) errors.push(`${r.status()}: ${r.url()}`);
  });
  // Third-party requests (none are expected) must not slow the test or leave the machine.
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, (route) => route.abort());
  await page.goto(`${origin}${BASE}${path}`, { waitUntil: "load" });
  return { page, context, errors };
}

const PAGES = ["", "use-cases.html", "pricing.html", "demo.html", "security.html", "privacy.html", "terms.html", "docs/", "docs/quickstart.html", "docs/how-it-works.html", "docs/mobile-apps.html", "docs/javascript-sdk.html", "docs/rest-api.html", "docs/self-hosting.html", "docs/configuration.html"];

test("every page loads without errors, on desktop and phone", async () => {
  for (const path of PAGES) {
    for (const mobile of [false, true]) {
      const { page, context, errors } = await open(path, { mobile });
      await page.waitForTimeout(path === "demo.html" ? 800 : 50);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${path || "/"} overflows horizontally by ${overflow}px (${mobile ? "phone" : "desktop"})`);
      assert.equal(await page.locator("h1").count(), 1, `${path || "/"} has one h1`);
      assert.deepEqual(errors, [], `${path || "/"} (${mobile ? "phone" : "desktop"})`);
      await context.close();
    }
  }
});

test("the engine lab loads the engine", async () => {
  const { page, context, errors } = await open("lab/");
  await page.waitForTimeout(1500);
  assert.deepEqual(errors, []);
  await context.close();
});

test("missing pages show the 404 page", async () => {
  const { page, context } = await open("missing-page.html");
  await assert.doesNotReject(page.getByRole("heading", { level: 1 }).waitFor());
  assert.match(await page.locator("h1").innerText(), /not found|404|exist|find that page/i);
  await context.close();
});

test("theme toggle, phone menu and docs navigation", async () => {
  const { page, context } = await open("docs/quickstart.html", { mobile: true });
  const before = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.locator(".theme-toggle").first().click();
  const afterTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  assert.notEqual(afterTheme, before);
  assert.equal(await page.evaluate(() => localStorage.getItem("quanta.site.theme")), afterTheme);

  const nav = page.locator("#main-nav");
  assert.equal(await nav.isVisible(), false, "nav is collapsed on a phone");
  await page.locator(".menu-toggle").click();
  await nav.getByRole("link", { name: "Pricing" }).waitFor({ state: "visible" });
  await context.close();

  const desk = await open("docs/quickstart.html");
  await desk.page.locator(".docs-nav").getByRole("link", { name: "Self-hosting" }).click();
  await desk.page.waitForURL(/self-hosting\.html$/);
  assert.match(await desk.page.locator("h1").innerText(), /Self-hosting/);
  // Headings have anchors and the copy button copies code.
  assert.ok((await desk.page.locator("h2[id]").count()) > 3);
  await desk.context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await desk.page.locator(".codeblock .copy").first().click();
  const copied = await desk.page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /docker|git clone/);
  await desk.context.close();
});

test("live demo searches on the device with the real engine", async () => {
  const { page, context, errors } = await open("demo.html");
  const q = page.locator("#q");
  await q.waitFor({ state: "visible" });
  await page.waitForFunction(() => !document.getElementById("q").disabled, null, { timeout: 15000 });
  assert.equal(await page.locator("#st-records").innerText(), "40");

  const before = await page.evaluate(() => performance.getEntriesByType("resource").length);
  await q.fill("waterproof boots");
  await page.waitForFunction(() => document.querySelectorAll("#results .result").length > 0);
  const first = await page.locator("#results .result").first().innerText();
  assert.match(first, /boot/i);
  const latency = await page.locator("#st-latency").innerText();
  assert.match(latency, /ms/);

  // Filters narrow results.
  await page.locator("[data-max='50']").click();
  await page.waitForTimeout(150);
  const prices = await page.locator("#results .result .price").allInnerTexts();
  assert.ok(prices.length > 0);
  for (const p of prices) {
    const price = Number(p.split("\n")[0].replace(/[^0-9.]/g, ""));
    assert.ok(price < 50, `${p.split("\n")[0]} is under $50`);
  }
  await page.locator("[data-max='50']").click();

  // No network traffic while searching.
  const afterSearch = await page.evaluate(() => performance.getEntriesByType("resource").length);
  assert.equal(afterSearch, before, "searching made no network requests");
  assert.equal(await page.locator("#st-net").innerText(), "0");

  if (SHOTS) await page.screenshot({ path: join(SHOTS, "website-demo.png") });

  // Scale up, then measure search latency with 10,040 records.
  await page.locator("#grow").click();
  await page.waitForFunction(() => document.getElementById("st-records").textContent.replace(/\D/g, "") === "10040", null, { timeout: 120000 });
  const times = [];
  for (const term of ["rain jacket", "camping stove", "trail running shoes", "sleeping bag", "headlamp", "kids backpack", "insulated bottle", "tent"]) {
    await q.fill(term);
    await page.waitForTimeout(120);
    times.push(Number((await page.locator("#st-latency").innerText()).replace(/[^0-9.]/g, "")));
  }
  times.sort((a, b) => a - b);
  console.log(`# demo search latency at 10,040 records (desktop Chromium): median ${times[times.length >> 1]} ms, max ${times.at(-1)} ms`);
  assert.ok(times[times.length >> 1] < 50, "searches stay fast at 10k records");
  assert.deepEqual(errors, []);
  await context.close();
});

test("screenshots", { skip: !SHOTS }, async () => {
  const shots = [
    ["", "website-home.png", {}],
    ["", "website-home-dark.png", { theme: "dark" }],
    ["pricing.html", "website-pricing.png", {}],
    ["use-cases.html", "website-use-cases.png", {}],
    ["docs/how-it-works.html", "website-docs.png", {}],
    ["", "website-home-mobile.png", { mobile: true }],
    ["docs/quickstart.html", "website-docs-mobile-dark.png", { mobile: true, theme: "dark" }],
  ];
  for (const [path, name, opts] of shots) {
    const { page, context } = await open(path, opts);
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(SHOTS, name) });
    await context.close();
  }
});
