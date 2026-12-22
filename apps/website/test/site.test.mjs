// Website checks: every internal link and anchor resolves, no unfilled placeholders, every page
// loads in a real browser without errors or horizontal overflow on a phone, and the live demo
// searches with the real WebAssembly engine without network requests.
//
//   npm test                     (builds first)
//   SCREENSHOTS=1 npm test       also writes docs/screenshots/website-*.png

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  for (const p of ["index.html", "get-started.html", "help.html", "contact.html", "about.html", "changelog.html", "use-cases.html", "pricing.html", "demo.html", "privacy.html", "terms.html", "security.html", "404.html", "docs/index.html", "docs/quickstart.html", "docs/how-it-works.html", "docs/self-hosting.html", "docs/configuration.html", "studio.html", "docs/no-server.html", "docs/embed.html", "docs/static-bundles.html"]) {
    assert.ok(pages.includes(p), `${p} is built`);
  }
  // The engine lab (lab/) is a standalone page copied as is.
  for (const f of htmlFiles(DIST).filter((x) => !relative(DIST, x).startsWith("lab/"))) {
    const html = readFileSync(f, "utf8");
    assert.doesNotMatch(html, /\{\{\w+\}\}/, `${relative(DIST, f)} has an unfilled placeholder`);
    assert.match(html, /<title>[^<]+<\/title>/);
    assert.match(html, /<meta name="description" content="[^"]{20,}"/, `${relative(DIST, f)} has a description`);
  }
  for (const f of ["lab/index.html", "sitemap.xml", "robots.txt", "manifest.webmanifest", "assets/og.png", "assets/engine/quanta_wasm_bg.wasm", "assets/demo-products.json", "assets/media/quanta-intro.mp4", "assets/media/quanta-intro.webm", "assets/media/quanta-intro-poster.jpg", "assets/site.css", "assets/fonts/inter-var-latin.woff2", "assets/js/background.js", "assets/quanta-search.js", "assets/sdk/dist/element.js", "assets/sdk/wasm/quanta_wasm_bg.wasm", "assets/bundles/demo/quanta.json", "assets/samples/faq.json"]) {
    assert.ok(existsSync(join(DIST, f)), `${f} exists`);
  }
});

test("every internal link and anchor resolves", () => {
  const broken = [];
  for (const f of htmlFiles(DIST)) {
    // Code samples are text, not links.
    const html = readFileSync(f, "utf8").replace(/<pre[\s\S]*?<\/pre>/g, "").replace(/<code>[\s\S]*?<\/code>/g, "");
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
      // <quanta-search src="folder/"> points at a bundle folder holding quanta.json.
      if (target.endsWith("/")) target = join(target, existsSync(join(target, "quanta.json")) ? "quanta.json" : "index.html");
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
  // SwiftShader gives headless Chromium WebGL, so the GPU background is tested too.
  browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

after(async () => {
  await browser?.close();
  server?.kill();
});

async function open(path, { mobile = false, theme, reducedMotion } = {}) {
  const context = await browser.newContext({
    reducedMotion: reducedMotion ? "reduce" : "no-preference",
    ...(mobile
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true }
      : { viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 }),
  });
  if (theme) await context.addInitScript((t) => localStorage.setItem("quanta.site.theme", t), theme);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("requestfailed", (r) => {
    // The browser cancels media requests on its own (it fetches a little, then the rest as needed).
    if (r.resourceType() === "media" && /ERR_ABORTED/.test(r.failure()?.errorText ?? "")) return;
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

const PAGES = ["", "studio.html", "docs/no-server.html", "docs/embed.html", "docs/static-bundles.html", "get-started.html", "help.html", "contact.html", "about.html", "changelog.html", "use-cases.html", "pricing.html", "demo.html", "security.html", "privacy.html", "terms.html", "docs/", "docs/quickstart.html", "docs/how-it-works.html", "docs/mobile-apps.html", "docs/javascript-sdk.html", "docs/rest-api.html", "docs/self-hosting.html", "docs/configuration.html"];

test("every page loads without errors, on desktop and phone", async () => {
  for (const path of PAGES) {
    for (const mobile of [false, true]) {
      const { page, context, errors } = await open(path, { mobile });
      await page.waitForTimeout(path === "demo.html" ? 800 : 50);
      // Compare with the device width, not innerWidth: a phone widens its layout viewport to fit wide content.
      const overflow = await page.evaluate((w) => document.documentElement.scrollWidth - w, mobile ? 390 : 1280);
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

test("Start free opens Studio, My projects opens saved projects, and the owner is credited", async () => {
  const { page, context } = await open("");
  const header = page.locator(".site-header");
  // No console is configured in site.config.json: Start free opens Quanta Studio (no server needed).
  assert.equal(await header.getByRole("link", { name: "Start free" }).getAttribute("href"), `${BASE}studio.html`);
  assert.equal(await header.getByRole("link", { name: "My projects" }).getAttribute("href"), `${BASE}studio.html#projects`);
  await header.getByRole("link", { name: "Start free" }).click();
  await page.waitForURL(/studio\.html$/);
  await page.locator("#drop").waitFor({ state: "visible" });
  const credit = page.locator(".owner-credit");
  assert.match(await credit.innerText(), /Created and owned by Vijendra Mane/);
  assert.equal(await credit.getByRole("link").getAttribute("href"), "https://github.com/vijendramane");
  // Get started still offers signing in to a self-hosted server and hosted early access.
  await page.goto(`${origin}${BASE}get-started.html`);
  assert.equal(await page.getByRole("link", { name: "Open Quanta Studio" }).getAttribute("href"), `${BASE}studio.html`);
  assert.equal(await page.getByRole("link", { name: "Request early access" }).isVisible(), true);
  assert.equal(await page.getByRole("link", { name: "Create a free account" }).isVisible(), false);
  await context.close();
});

test("Sign in to your server: validates the address and opens its console", async () => {
  const { page, context } = await open("get-started.html#sign-in");
  const msg = page.locator("#signin-msg");
  await page.getByRole("button", { name: "Continue" }).click();
  assert.match(await msg.innerText(), /Enter your server's address/);
  await page.locator("#server").fill("not a server");
  await page.getByRole("button", { name: "Continue" }).click();
  assert.match(await msg.innerText(), /doesn't look like|full address/);
  await page.locator("#server").fill("http://quanta.example.com");
  await page.getByRole("button", { name: "Continue" }).click();
  assert.match(await msg.innerText(), /https/);
  // A reachable server: the test's own address stands in for a Quanta server.
  const host = new URL(origin).host;
  await page.route(`${origin}/login`, (r) => r.fulfill({ contentType: "text/html", body: "<title>Console login</title><h1>Console login</h1>" }));
  await page.locator("#server").fill(host);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(`${origin}/login`);
  // Same origin in this test, so the remembered address is visible here.
  assert.equal(await page.evaluate(() => localStorage.getItem("quanta.site.server")), origin);
  await page.goto(`${origin}${BASE}get-started.html#sign-in`);
  assert.equal(await page.locator("#server").inputValue(), origin, "address remembered");
  await context.close();
});

test("home page animations run: background, orb, hero search, phone, steps, features, race, video", async () => {
  const { page, context, errors } = await open("");
  // The GPU background runs where WebGL exists (headless Chromium may have none: then the CSS gradient stays).
  const gl = await page.evaluate(() => !!document.createElement("canvas").getContext("webgl"));
  if (gl) await page.waitForFunction(() => document.documentElement.classList.contains("bg-live"));
  // The orb draws points.
  await page.waitForTimeout(300);
  const painted = await page.evaluate(() => {
    const c = document.getElementById("orb");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4 * 97) if (d[i] > 0) n++;
    return n;
  });
  assert.ok(painted > 0, "the orb canvas is painted");
  // The hero search bar types a new query and shows what it understood.
  const hq = await page.locator("#hq-text").innerText();
  await page.waitForFunction((q) => document.getElementById("hq-text").textContent !== q && document.getElementById("hero-query").classList.contains("done"), hq, { timeout: 12000 });
  assert.ok((await page.locator("#hq-meaning span").count()) >= 3);
  // The phone types a new query.
  await page.locator("#phone").scrollIntoViewIfNeeded();
  const first = await page.locator("#ph-q").innerText();
  await page.waitForFunction((q) => document.getElementById("ph-q").textContent !== q && document.querySelectorAll("#ph-results .row.show").length === 4, first, { timeout: 12000 });
  // How it works: clicking a step selects it and lights the matching part of the diagram.
  await page.locator("#how").scrollIntoViewIfNeeded();
  await page.getByRole("tab", { name: /Search runs on the phone/ }).click();
  assert.equal(await page.getByRole("tab", { name: /Search runs on the phone/ }).getAttribute("aria-selected"), "true");
  assert.ok(await page.locator("#b-offline").evaluate((e) => e.classList.contains("on")));
  // The feature grid is live: the latency chart and version counter move.
  await page.locator("#features").scrollIntoViewIfNeeded();
  const v0 = await page.locator("#bt-version").innerText();
  await page.waitForFunction((v) => document.getElementById("bt-version").textContent !== v, v0, { timeout: 6000 });
  assert.equal(await page.locator("#bt-bars i").count(), 24);
  // The race finishes with results.
  await page.locator("#race").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll("#race .res")].every((r) => r.textContent !== "–"), null, { timeout: 8000 });
  assert.match(await page.locator("#race").innerText(), /No results/);
  // The video loads and plays.
  await page.locator("#film").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.getElementById("intro-video").currentTime > 0.5, null, { timeout: 10000 });
  const dur = await page.evaluate(() => document.getElementById("intro-video").duration);
  assert.ok(dur > 25 && dur < 40, `video is about 30 s (${dur})`);
  assert.deepEqual(errors, []);
  await context.close();
});

test("with reduced motion everything is visible and still", async () => {
  const { page, context, errors } = await open("", { reducedMotion: true });
  await page.waitForTimeout(400);
  const hidden = await page.evaluate(() => [...document.querySelectorAll(".reveal")].filter((e) => getComputedStyle(e).opacity !== "1").length);
  assert.equal(hidden, 0);
  const q = await page.locator("#ph-q").innerText();
  const hq = await page.locator("#hq-text").innerText();
  await page.waitForTimeout(3500);
  assert.equal(await page.locator("#ph-q").innerText(), q, "the phone does not animate");
  assert.equal(await page.locator("#hq-text").innerText(), hq, "the hero search does not animate");
  assert.equal(await page.locator("#hq-result").evaluate((e) => getComputedStyle(e).opacity), "1", "the hero result is visible");
  assert.equal(await page.evaluate(() => document.getElementById("intro-video").paused), true, "the video does not autoplay");
  assert.deepEqual(errors, []);
  await context.close();
});

test("missing pages show the 404 page", async () => {
  const { page, context } = await open("missing-page.html");
  await assert.doesNotReject(page.getByRole("heading", { level: 1 }).waitFor());
  assert.match(await page.locator("h1").innerText(), /not found|404|exist|find that page/i);
  await context.close();
});

test("header menus open, close and lead to every section", async () => {
  const { page, context, errors } = await open("pricing.html");
  const nav = page.locator("#main-nav");
  assert.equal(await nav.getByRole("link", { name: "Pricing" }).getAttribute("aria-current"), "page");
  const resources = nav.getByRole("button", { name: "Resources" });
  await resources.click();
  assert.equal(await resources.getAttribute("aria-expanded"), "true");
  await nav.getByRole("menuitem", { name: /Help center/ }).waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  assert.equal(await resources.getAttribute("aria-expanded"), "false");
  await nav.getByRole("menuitem", { name: /Help center/ }).waitFor({ state: "hidden" });
  // Product menu links into the home page sections.
  await nav.getByRole("button", { name: "Product" }).click();
  await nav.getByRole("menuitem", { name: /How it works/ }).click();
  await page.waitForURL(/\/Quanta\/#how$/);
  // Footer: every group is there and the contact, help and about pages are linked.
  const footer = page.locator(".site-footer");
  for (const h of ["Product", "Developers", "Support", "Company"]) assert.equal(await footer.getByRole("heading", { name: h }).count(), 1, `footer has ${h}`);
  for (const l of ["Help center", "Contact us", "About", "Changelog"]) assert.ok((await footer.getByRole("link", { name: l }).count()) >= 1, `footer links ${l}`);
  assert.deepEqual(errors, []);
  await context.close();
});

test("help center: search filters the answers, topics open their group", async () => {
  const { page, context, errors } = await open("help.html");
  const total = await page.locator("#help-list details").count();
  assert.ok(total >= 18, `${total} answers`);
  await page.locator("#help-q").fill("offline");
  const visible = await page.locator("#help-list details:visible").count();
  assert.ok(visible > 0 && visible < total, `${visible} of ${total} answers match "offline"`);
  assert.match(await page.locator("#help-count").innerText(), new RegExp(`${visible} of ${total}`));
  assert.ok(await page.locator("#help-list details:not([hidden])").evaluateAll((ds) => ds.length > 0 && ds[0].open), "the best match is opened");
  assert.match(page.url(), /\?q=offline/);
  await page.locator("#help-q").fill("zzzz nothing matches");
  await page.locator("#help-empty").waitFor({ state: "visible" });
  await page.locator("#help-q").fill("");
  await page.locator("#topics").getByRole("link", { name: /Self-hosting/ }).click();
  await page.waitForURL(/#hosting$/);
  await page.waitForFunction(() => document.querySelector("#hosting details").open);
  assert.deepEqual(errors, []);
  await context.close();
});

test("contact form: validates, preselects the topic and prepares the message", async () => {
  const { page, context, errors } = await open("contact.html?topic=support");
  assert.equal(await page.locator("#topic").inputValue(), "support");
  assert.equal(await page.locator('.way[data-topic="support"]').getAttribute("aria-pressed"), "true");
  // No contact email is configured, so messages go to GitHub, and no email address is asked for (it would be public).
  assert.equal(await page.locator('input[name="email"]').isVisible(), false);
  const send = page.getByRole("button", { name: /Send message/ });
  await send.click();
  assert.match(await page.locator("#contact-msg").innerText(), /name/);
  await page.locator('input[name="name"]').fill("Test Person");
  await send.click();
  assert.match(await page.locator("#contact-msg").innerText(), /message/);
  await page.getByRole("button", { name: /Sales & business/ }).click();
  assert.equal(await page.locator("#topic").inputValue(), "sales");
  await page.locator('input[name="company"]').fill("Trailgear");
  await page.locator("textarea").fill("We'd like offline search for 20,000 products.");
  // Capture the GitHub tab instead of opening it (the test makes no outside requests).
  await page.evaluate(() => { window.open = (u) => { window.__opened = u; return {}; }; });
  await send.click();
  const url = new URL(await page.evaluate(() => window.__opened));
  assert.equal(`${url.origin}${url.pathname}`, "https://github.com/vijendramane/Quanta/issues/new");
  assert.equal(url.searchParams.get("title"), "[Sales & business] Trailgear");
  assert.match(url.searchParams.get("body"), /Name: Test Person[\s\S]*20,000 products/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("about and changelog: owner, roadmap and releases", async () => {
  const about = await open("about.html");
  assert.match(await about.page.locator(".founder").innerText(), /Vijendra Mane/);
  assert.ok((await about.page.locator(".roadmap li").count()) >= 4);
  await about.context.close();
  const log = await open("changelog.html");
  const releases = await log.page.locator(".release").count();
  assert.ok(releases >= 4);
  const dates = await log.page.locator(".release time").evaluateAll((ts) => ts.map((t) => t.getAttribute("datetime")));
  assert.deepEqual([...dates].sort().reverse(), dates, "newest first");
  assert.deepEqual(log.errors, []);
  await log.context.close();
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

  if (SHOTS) {
    await page.addStyleTag({ content: ".bg-grain { display: none }" });
    await page.screenshot({ path: join(SHOTS, "website-demo.jpg"), quality: 88 });
  }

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

/** Entries of a stored (uncompressed) zip, as Studio writes them. */
function unzip(buf) {
  const out = {};
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let i = 0;
  while (dv.getUint32(i, true) === 0x04034b50) {
    assert.equal(dv.getUint16(i + 8, true), 0, "stored entries");
    const size = dv.getUint32(i + 18, true);
    const nameLen = dv.getUint16(i + 26, true);
    const extra = dv.getUint16(i + 28, true);
    const name = new TextDecoder().decode(buf.subarray(i + 30, i + 30 + nameLen));
    const start = i + 30 + nameLen + extra;
    out[name] = buf.subarray(start, start + size);
    i = start + size;
  }
  return out;
}

test("Studio: CSV file to search, try it, download, host the bundle, search offline", async () => {
  const { page, context, errors } = await open("studio.html");
  const csv = [
    "sku,title,summary,section,price,link",
    'a1,Reset your password,"Open Settings, then Security, then choose Reset password",Account,0,/help/password',
    "a2,Change your plan,Upgrade or downgrade from the Billing page at any time,Billing,0,/help/plan",
    "a3,Download invoices,Every invoice is a PDF under Billing then History,Billing,0,/help/invoices",
    "a4,Delete your account,Contact support to remove your data permanently,Account,0,/help/delete",
    "a5,Use the mobile app,Install from the App Store or Google Play and sign in,Apps,0,/help/mobile",
    "a6,Work offline,Saved items stay available with no connection,Apps,0,/help/offline",
  ].join("\n");
  await page.locator("#file").setInputFiles({ name: "help-articles.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });

  // 2: fields, with sensible defaults guessed from the columns.
  await page.locator('[data-panel="2"]').waitFor({ state: "visible" });
  assert.match(await page.locator("#data-summary").innerText(), /6 rows and 6 columns/);
  assert.equal(await page.locator("#col-name").inputValue(), "help-articles");
  const row = (name) => page.locator("#fields tbody tr").filter({ has: page.locator(".col-name", { hasText: new RegExp(`^${name}$`) }) });
  const checked = (name, col) => row(name).locator("td").nth(col).locator("input").isChecked();
  assert.equal(await checked("title", 2), true, "title is searched");
  assert.equal(await checked("summary", 2), true, "summary is searched");
  assert.equal(await checked("title", 3), true, "title shown as title");
  assert.equal(await checked("summary", 4), true, "summary shown as description");
  assert.equal(await checked("section", 5), true, "section becomes chips");
  assert.equal(await checked("link", 7), true, "link column detected");
  assert.equal(await page.locator("#id-field").inputValue(), "sku");
  // Nothing to search: building is blocked.
  await row("title").locator("td").nth(2).locator("label").click();
  await row("summary").locator("td").nth(2).locator("label").click();
  await row("section").locator("td").nth(2).locator("label").click();
  assert.equal(await page.locator("#build").isDisabled(), true);
  await row("title").locator("td").nth(2).locator("label").click();
  await row("summary").locator("td").nth(2).locator("label").click();

  // 3: build and try the real widget on the in-memory bundle.
  await page.locator("#build").click();
  await page.locator('[data-panel="3"]').waitFor({ state: "visible", timeout: 20000 });
  await page.waitForFunction(() => document.getElementById("st-records").textContent === "6"); // counts up
  const widget = page.locator("#preview quanta-search");
  await widget.evaluate((el) => (el.value = "forgot my password"));
  await page.waitForFunction(() => document.querySelector("#preview quanta-search").shadowRoot.querySelector("li .t span")?.textContent === "Reset your password");
  const chips = await widget.evaluate((el) => [...el.shadowRoot.querySelectorAll(".chip")].map((c) => c.textContent));
  assert.deepEqual(chips, ["All", "Account", "Apps", "Billing"]);

  // 4: publish: the snippet and the zip.
  await page.getByRole("button", { name: "Publish it free →" }).click();
  await page.locator('[data-panel="4"]').waitFor({ state: "visible" });
  assert.match(await page.locator("#snippet").innerText(), /<quanta-search src="search\/" collection="help-articles"/);
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#dl-zip").click()]);
  assert.equal(download.suggestedFilename(), "help-articles-search.zip");
  const { readFile } = await import("node:fs/promises");
  const files = unzip(new Uint8Array(await readFile(await download.path())));
  const names = Object.keys(files).sort();
  const manifest = JSON.parse(new TextDecoder().decode(files["search/quanta.json"]));
  const entry = manifest.collections["help-articles"];
  assert.deepEqual(names, ["README.txt", "index.html", "search/quanta.json", `search/${entry.file}`].sort());
  assert.equal(entry.records, 6);
  assert.equal(entry.display.url, "link");

  // The project is remembered in this browser.
  await page.goto(`${origin}${BASE}studio.html#projects`);
  await page.locator(".project", { hasText: "help-articles" }).waitFor();
  assert.deepEqual(errors, []);
  await context.close();

  // Host the unzipped bundle on "another website" and open its index.html with the widget.
  const host = await browser.newContext();
  const site = await host.newPage();
  const siteErrors = [];
  site.on("pageerror", (e) => siteErrors.push(String(e)));
  site.on("console", (m) => process.env.DEBUG_SITE && console.log("site:", m.type(), m.text()));
  site.on("requestfailed", (r) => process.env.DEBUG_SITE && console.log("failed:", r.url(), r.failure()?.errorText));
  let hostDown = false;
  // The widget script comes from the Quanta website (another origin, as in real use), with CORS.
  const html = new TextDecoder().decode(files["index.html"]).replace(/src="https?:\/\/[^"]+\/assets\/quanta-search\.js"/, `src="https://quanta-site.example${BASE}assets/quanta-search.js"`);
  assert.match(html, /quanta-site\.example/, "sample page loads the widget from the Quanta website");
  const TYPES = { ".js": "text/javascript", ".wasm": "application/wasm" };
  await site.route("https://quanta-site.example/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice(BASE.length);
    const file = join(DIST, path);
    if (!existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ body: readFileSync(file), headers: { "content-type": TYPES[path.slice(path.lastIndexOf("."))] ?? "application/octet-stream", "access-control-allow-origin": "*" } });
  });
  await site.route("https://customer.example/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (hostDown && path.startsWith("search/")) return route.abort("internetdisconnected");
    if (path === "index.html") return route.fulfill({ contentType: "text/html", body: html });
    const body = files[path];
    return body ? route.fulfill({ body: Buffer.from(body), headers: { "access-control-allow-origin": "*" } }) : route.fulfill({ status: 404 });
  });
  const search = async () => {
    await site.goto("https://customer.example/");
    const el = site.locator("quanta-search");
    await site.waitForFunction(() => document.querySelector("quanta-search")?.collection?.size === 6, null, { timeout: 15000 });
    await el.evaluate((x) => (x.value = "where are my invoices"));
    await site.waitForFunction(() => document.querySelector("quanta-search").shadowRoot.querySelector("li .t span")?.textContent === "Download invoices");
    // Choosing a result opens its link.
    await el.evaluate((x) => x.shadowRoot.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })));
    await site.waitForURL("https://customer.example/help/invoices");
  };
  await search();
  hostDown = true; // second visit: the search folder can't be reached, the saved copy answers
  await search();
  assert.deepEqual(siteErrors, []);
  await host.close();
});

test("home: the real widget searches the static sample bundle", async () => {
  const { page, context, errors } = await open("");
  await page.locator("#no-server").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.getElementById("home-search")?.shadowRoot?.querySelectorAll("li").length > 0, null, { timeout: 15000 });
  await page.locator("#home-search").evaluate((el) => (el.value = "waterproof jacket for rain"));
  await page.waitForFunction(() => document.getElementById("home-search").shadowRoot.querySelector("li .t span")?.textContent === "Packable Rain Jacket");
  assert.match(await page.locator("#home-search").evaluate((el) => el.shadowRoot.querySelector(".status").textContent), /ms on this device/);
  assert.deepEqual(errors, []);
  await context.close();
});

/** Run a query in the page's widget and return what it shows. */
const ask = (page, sel, q) =>
  page.evaluate(
    ([sel, q]) =>
      new Promise((resolve) => {
        const el = document.querySelector(sel);
        el.addEventListener(
          "quanta-results",
          () => resolve({ titles: [...el.shadowRoot.querySelectorAll("li .t span")].map((x) => x.textContent), status: el.shadowRoot.querySelector(".st").textContent, badge: el.shadowRoot.querySelector(".badge")?.textContent, empty: el.shadowRoot.querySelector(".empty")?.textContent }),
          { once: true },
        );
        el.value = q;
      }),
    [sel, q],
  );

test("search widget: advertised examples are true, nonsense finds nothing, lifecycle is clean", async () => {
  const { page, context, errors } = await open("docs/embed.html");
  const S = "quanta-search";
  await page.waitForFunction((s) => document.querySelector(s)?.collection, S);
  for (const [q, first] of [
    ["boots for wet hikes", "Trailblazer Hiking Boots"],
    ["waterproof jacket for rain", "Packable Rain Jacket"],
    ["shoes for rain", "Rain Boots"],
  ]) {
    assert.equal((await ask(page, S, q)).titles[0], first, q);
  }
  for (const [typo, first, word] of [["jackt", /Jacket/, "jacket"], ["waterprof boots", /Boots/, "waterproof boots"], ["sleping bag", /Sleeping Bag/, "sleeping bag"], ["helmett", /Helmet/, "helmet"]]) {
    const r = await ask(page, S, typo);
    assert.match(r.titles[0], first, typo);
    assert.match(r.status, new RegExp(`for “${word}”`));
  }
  assert.match((await ask(page, S, "waterproof jacket for rain")).badge, /^\$\d/);
  for (const q of ["asdkjh qwe", "tax return", "mortgage broker", "quantum physics", "!!!", "🙂"]) {
    const r = await ask(page, S, q);
    assert.deepEqual(r.titles, [], `${q}: ${r.titles}`);
    assert.match(r.empty, /Nothing matches/);
    assert.match(r.status, /^No results/);
  }
  // Attributes react; a wrong currency code falls back to the plain number.
  await page.evaluate((s) => document.querySelector(s).setAttribute("currency", "EUR"), S);
  assert.match((await ask(page, S, "tent")).badge, /€/);
  await page.evaluate((s) => document.querySelector(s).setAttribute("currency", "nonsense"), S);
  assert.match((await ask(page, S, "tent")).badge, /^[\d.,]+$/);
  await page.evaluate((s) => document.querySelector(s).setAttribute("min-score", "0"), S);
  assert.equal((await ask(page, S, "tax return")).titles.length, 8, "min-score=0 shows the nearest records");
  // Moving the element (as frameworks and drag and drop do) keeps the query and reloads once.
  const moved = await page.evaluate(async (s) => {
    const el = document.querySelector(s);
    el.removeAttribute("min-score");
    const old = el.collection;
    el.value = "tent";
    const ready = new Promise((r) => el.addEventListener("quanta-ready", r, { once: true }));
    const home = el.parentElement;
    el.remove();
    home.append(el);
    await ready;
    await new Promise((r) => el.addEventListener("quanta-results", r, { once: true }));
    // Removed while still loading: nothing is left syncing in the background.
    const other = document.createElement("quanta-search");
    other.setAttribute("src", el.getAttribute("src"));
    let late = false;
    other.addEventListener("quanta-ready", () => (late = true));
    home.append(other);
    other.remove();
    await new Promise((r) => setTimeout(r, 600));
    return { fresh: el.collection !== old, first: el.shadowRoot.querySelector("li .t span").textContent, late, leaked: !!other.collection };
  }, S);
  assert.deepEqual(moved, { fresh: true, first: "Two Person Tent", late: false, leaked: false });

  // Offline with a saved copy, also when the tag does not name the collection.
  const offline = await page.evaluate(async (s) => {
    const make = async (down) => {
      const el = document.createElement("quanta-search");
      el.fetchImpl = down ? async () => Promise.reject(new TypeError("Failed to fetch")) : fetch.bind(window);
      el.setAttribute("src", document.querySelector(s).getAttribute("src"));
      const done = new Promise((r) => ["quanta-ready", "quanta-error"].forEach((e) => el.addEventListener(e, () => r(e))));
      document.body.append(el);
      const out = await done;
      el.remove();
      return out;
    };
    return [await make(false), await make(true)];
  }, S);
  assert.deepEqual(offline, ["quanta-ready", "quanta-ready"]);
  assert.deepEqual(errors, []);
  await context.close();
});

test("Studio: spreadsheets, old encodings, hostile text, edits after a build, big files", async () => {
  const { page, context, errors } = await open("studio.html");
  const dialogs = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), d.dismiss()));
  const drop = (name, data) => page.locator("#file").setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(data) });
  const build = async (timeout = 20000) => {
    await page.locator("#build").click();
    await page.locator('[data-panel="3"]').waitFor({ state: "visible", timeout });
    await page.waitForFunction(() => document.querySelector("#preview quanta-search")?.collection);
  };
  await drop("book.xlsx", "PK\x03\x04 binary");
  await page.locator("#data-error", { hasText: "save it as CSV" }).waitFor();
  await drop("menu.csv", Buffer.from("name;info\nCaf\xe9 cr\xe8me;hot drink\nTh\xe9;hot leaves\n", "latin1"));
  await page.locator(".example", { hasText: "Café crème" }).waitFor();

  // Text from the file is only ever shown as text; script links are not followed.
  const x = '"><img src=x onerror=alert(1)>';
  await drop("x.json", JSON.stringify([1, 2, 3].map((i) => ({ ["na" + x]: `hello ${i} ${x}`, url: "javascript:alert(2)", category: i % 2 ? x : "b" }))));
  await page.locator(".col-name", { hasText: "onerror" }).waitFor();
  await page.locator('[data-role="url"][aria-label="url url"]').evaluate((e) => !e.checked && e.click());
  await build();
  assert.equal((await ask(page, "#preview quanta-search", "hello")).titles.length, 3);
  await page.locator("#preview quanta-search").evaluate((e) => e.shadowRoot.querySelector("li").click());
  assert.equal(await page.evaluate(() => document.querySelectorAll("#studio img").length + document.querySelector("#preview quanta-search").shadowRoot.querySelectorAll("img").length), 0);
  assert.deepEqual(dialogs, []);

  // Changing the fields after a build retires the old result until it is rebuilt.
  await page.locator('.steps [data-step="2"]').click();
  assert.equal(await page.locator('.steps [data-step="4"]').isEnabled(), true);
  await page.locator("#col-name").fill("renamed");
  assert.equal(await page.locator('.steps [data-step="4"]').isDisabled(), true);
  await build();
  await page.getByRole("button", { name: "Publish it free →" }).click();
  assert.match(await page.locator("#snippet").innerText(), /collection="renamed"/);
  await page.getByRole("tab", { name: "JavaScript" }).click();
  const url = (await page.locator("#snippet").innerText()).match(/npm install (\S+)/)[1];
  assert.ok(existsSync(join(DIST, new URL(url).pathname.slice(BASE.length))), `${url} is part of the site`);

  // 5,000 rows: finishes quickly and the page stays responsive.
  await drop("big.csv", "name,description,category\n" + Array.from({ length: 5000 }, (_, i) => `Item ${i} boots,lightweight waterproof thing number ${i} for camping,c${i % 8}`).join("\n"));
  await page.locator("#data-summary", { hasText: "5,000 rows" }).waitFor();
  await page.evaluate(() => {
    window.freeze = 0;
    let last = performance.now();
    setInterval(() => ((window.freeze = Math.max(window.freeze, performance.now() - last)), (last = performance.now())), 10);
  });
  const t = Date.now();
  await build(60000);
  const freeze = await page.evaluate(() => Math.round(window.freeze));
  if (process.env.DEBUG_SITE) console.log(`5,000 rows: ${Date.now() - t} ms, longest freeze ${freeze} ms`);
  assert.ok(freeze < 2500, `longest freeze ${freeze} ms`);
  assert.deepEqual(errors, []);
  await context.close();
});

test("the package on the site installs and builds a bundle, as the docs say", () => {
  const dir = mkdtempSync(join(tmpdir(), "quanta-install-"));
  try {
    const { version } = JSON.parse(readFileSync(join(HERE, "../../packages/sdk-js/package.json"), "utf8"));
    writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
    writeFileSync(join(dir, "products.csv"), "name,description\nTrail boots,for wet hikes\n");
    const npm = (...a) => execFileSync("npm", a, { cwd: dir, encoding: "utf8", stdio: "pipe" });
    npm("install", "--no-audit", "--no-fund", "--offline", join(DIST, `assets/sdk/quanta-search-${version}.tgz`));
    assert.match(npm("exec", "--offline", "--", "quanta-build", "products.csv", "--out", "search"), /1 records/);
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", 'import { Quanta } from "quanta-search"; import "quanta-search/element"; import { FileStorage } from "quanta-search/node"; console.log(typeof Quanta.static, typeof FileStorage)'], { cwd: dir, encoding: "utf8" });
    assert.equal(out.trim(), "function function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The old name belongs to somebody else on npm: no page may tell people to install it.
  for (const f of htmlFiles(DIST)) assert.doesNotMatch(readFileSync(f, "utf8"), /quanta-sdk/, relative(DIST, f));
});

test("screenshots", { skip: !SHOTS }, async () => {
  const shots = [
    ["", "website-home.jpg", {}],
    ["", "website-home-dark.jpg", { theme: "dark" }],
    ["pricing.html", "website-pricing.jpg", {}],
    ["use-cases.html", "website-use-cases.jpg", {}],
    ["docs/how-it-works.html", "website-docs.jpg", {}],
    ["", "website-home-mobile.jpg", { mobile: true }],
    ["get-started.html", "website-get-started.jpg", {}],
    ["help.html", "website-help.jpg", {}],
    ["contact.html", "website-contact.jpg", {}],
    ["about.html", "website-about.jpg", {}],
    ["", "website-home-light.jpg", { theme: "light" }],
    ["docs/quickstart.html", "website-docs-mobile-dark.jpg", { mobile: true, theme: "dark" }],
    ["studio.html", "website-studio.jpg", {}],
    ["docs/embed.html", "website-widget.jpg", {}],
  ];
  for (const [path, name, opts] of shots) {
    const { page, context } = await open(path, opts);
    await page.waitForTimeout(1500); // let scroll-in animations finish
    // The film grain is invisible at this size but makes PNGs several times larger.
    await page.addStyleTag({ content: ".bg-grain { display: none }" });
    await page.screenshot({ path: join(SHOTS, name), quality: 88 }); // JPEG: the gradients band as PNG palettes and are huge as full PNGs
    await context.close();
  }
});
