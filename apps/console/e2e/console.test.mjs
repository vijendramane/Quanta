// End-to-end test of the Console: a real quanta-server serving the built console,
// driven by Chromium through the whole journey a business goes through.
// Run: npm run build && cargo build -p quanta-server && npm run test:e2e
// Set SCREENSHOTS=1 to refresh docs/screenshots/console-*.png.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const ROOT = new URL("../../../", import.meta.url).pathname;
const BIN = process.env.QUANTA_SERVER_BIN ?? join(ROOT, "target/debug/quanta-server");
const DIST = join(ROOT, "apps/console/dist");
const SHOTS = process.env.SCREENSHOTS ? join(ROOT, "docs/screenshots") : null;

let proc, dir, base, browser;
const logs = [];

const freePort = () =>
  new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

async function lastLink(kind) {
  // Emails are sent in the background; give the log a moment.
  for (let tries = 0; tries < 50; tries++) {
    for (let i = logs.length - 1; i >= 0; i--) {
      const l = logs[i];
      const link = l.fields?.link ?? l.link;
      if (typeof link === "string" && link.includes(kind)) return link;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  console.error(logs.slice(-5));
  return null;
}

before(async () => {
  assert.ok(existsSync(BIN), "build the server first: cargo build -p quanta-server");
  assert.ok(existsSync(join(DIST, "index.html")), "build the console first: npm run build");
  dir = await mkdtemp(join(tmpdir(), "quanta-console-e2e-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const cfg = join(dir, "quanta.toml");
  await writeFile(
    cfg,
    `[server]
bind = "127.0.0.1:${port}"
public_url = "${base}"
console_dir = "${DIST}"
docs_url = "https://example.com/docs/"
website_url = "https://example.com/"
[storage]
data_dir = "${join(dir, "data")}"
[log]
format = "json"
level = "info"
`,
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("QUANTA_")));
  proc = spawn(BIN, ["--config", cfg, "serve"], { env, stdio: ["ignore", "pipe", "inherit"] });
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        logs.push(JSON.parse(line));
      } catch {}
    }
  });
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/readyz`)).ok) break;
    } catch {}
    if (i > 200) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 50));
  }
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (proc) {
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r));
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `console-${name}.png`), fullPage: false });
}

test("a business signs up, imports its catalogue, creates keys, and its app searches offline", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));

  // Signed-out visitors land on the sign-in page.
  await page.goto(base + "/p/whatever/keys");
  await page.waitForURL(/\/login\?next=/);
  await page.getByRole("heading", { name: "Welcome back" }).waitFor();
  await shot(page, "login");

  // Sign up.
  await page.getByRole("link", { name: "Create an account" }).click();
  await page.getByLabel("Your name").fill("Asha Patel");
  await page.getByLabel("Work email").fill("asha@trailgear.test");
  await page.getByLabel("Password").fill("correct horse battery");
  const create = page.getByRole("button", { name: "Create account" });
  assert.equal(await create.isDisabled(), true, "terms must be accepted");
  await page.getByRole("checkbox").check();
  await create.click();
  await page.getByRole("heading", { name: "Welcome, Asha" }).waitFor();
  await page.getByText("Confirm your email address").waitFor();

  // Creating a project before verifying is refused with a clear message.
  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByLabel("Project name").fill("Trailgear Shop");
  await page.getByRole("button", { name: "Create project" }).click();
  await page.getByText(/verify|confirm/i).nth(1).waitFor();
  await page.getByRole("button", { name: "Cancel" }).click();

  // Verify through the emailed link (log mode prints it).
  const link = await lastLink("verify-email");
  assert.ok(link, "verification link logged");
  await page.goto(link);
  await page.getByText("Your email address is verified").waitFor();
  await page.getByRole("link", { name: "Go to the console" }).click();
  await page.getByRole("heading", { name: "Create your first project" }).waitFor();

  await page.getByRole("button", { name: "New project" }).first().click();
  await page.getByLabel("Project name").fill("Trailgear Shop");
  await page.getByRole("button", { name: "Create project" }).click();
  await page.getByRole("heading", { name: "Trailgear Shop" }).waitFor();
  await page.getByText("Get started").waitFor();
  await shot(page, "overview-new");

  // Create a collection.
  await page.getByRole("link", { name: "New collection" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Products");
  assert.equal(await page.getByLabel("Name", { exact: true }).inputValue(), "products");
  await page.getByLabel("Description (optional)").fill("Outdoor shop catalogue");
  await shot(page, "new-collection");
  await page.getByRole("button", { name: "Create collection" }).click();
  await page.getByRole("heading", { name: "products" }).waitFor();

  // Import the sample CSV.
  await page.getByRole("tab", { name: "Import" }).click();
  await page.locator('input[type="file"]').setInputFiles(join(ROOT, "examples/data/products.csv"));
  await page.getByText("products.csv").waitFor();
  const textBox = (name) => page.locator("label.check", { hasText: new RegExp(`^${name}$`) }).first().locator("input");
  assert.equal(await page.locator("select").first().inputValue(), "id");
  assert.ok(await textBox("name").isChecked());
  assert.ok(await textBox("description").isChecked());
  await shot(page, "import");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await page.getByRole("heading", { name: "Import finished" }).waitFor({ timeout: 30_000 });
  await page.getByText("40 imported").waitFor();

  // Search playground with a filter.
  await page.getByRole("tab", { name: "Search playground" }).click();
  await page.getByLabel("Query").fill("waterproof boots for hiking");
  await page.getByRole("button", { name: "Search" }).click();
  await page.locator(".hit").first().waitFor();
  assert.equal(await page.locator(".hit .hit-id").first().textContent(), "sku-1001");
  await shot(page, "search");
  await page.getByLabel("Filter (optional)").fill('{"category": "jackets", "price": {"$lt": 100}}');
  await page.getByRole("button", { name: "Search" }).click();
  await page.waitForFunction(() => document.querySelector(".hit .hit-id")?.textContent === "sku-1012");
  const ids = await page.locator(".hit .hit-id").allTextContents();
  assert.deepEqual(ids.sort(), ["sku-1012", "sku-1013", "sku-1014"].sort());

  // Records: browse and open one.
  await page.getByRole("tab", { name: "Records" }).click();
  await page.getByText("40 records").waitFor();
  await page.getByRole("cell", { name: "sku-1003", exact: true }).click();
  await page.getByText('"brand": "Urbano"').waitFor();
  await page.keyboard.press("Escape");

  // Keys: publishable for the app, secret for the backend.
  await page.getByRole("link", { name: "API keys" }).click();
  await page.getByRole("button", { name: "Create key" }).first().click();
  await page.getByLabel("Name").fill("Android app");
  await page.getByRole("button", { name: "Create key" }).last().click();
  const publicKey = await page.getByTestId("new-key").textContent();
  assert.match(publicKey, /^qk_public_/);
  await shot(page, "new-key");
  const done = page.getByRole("button", { name: "Done" });
  assert.equal(await done.isDisabled(), true);
  await page.getByLabel("I've copied the key somewhere safe").check();
  await done.click();
  await page.getByRole("button", { name: "Create key" }).first().click();
  await page.getByLabel("Name").fill("Backend");
  await page.getByText("For your server. Read and write.").click();
  await page.getByRole("button", { name: "Create key" }).last().click();
  const secretKey = await page.getByTestId("new-key").textContent();
  assert.match(secretKey, /^qk_secret_/);
  await page.getByLabel("I've copied the key somewhere safe").check();
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("cell", { name: "Backend" }).waitFor();
  await shot(page, "keys");

  // The business's app uses the publishable key with the SDK: sync, then search offline.
  const { Quanta, MemoryStorage } = await import(join(ROOT, "packages/sdk-js/dist/index.js"));
  const app = new Quanta({ apiKey: publicKey, baseUrl: base });
  const products = await app.sync("products", { storage: new MemoryStorage(), intervalMs: 0 });
  assert.equal(products.size, 40);
  const local = await products.search({ text: "winter parka with hood", k: 3, filter: { in_stock: true } });
  assert.equal(local.source, "local");
  assert.equal(local.results[0].id, "sku-1011");
  // The backend updates a price; the app picks it up incrementally.
  const backend = new Quanta({ apiKey: secretKey, baseUrl: base });
  await backend.collection("products").upsert([{ id: "sku-1011", text: "Insulated Winter Parka", metadata: { price: 199, in_stock: true } }]);
  const r = await products.sync();
  assert.equal(r.kind, "changes");
  assert.equal(products.get("sku-1011").metadata.price, 199);
  products.close();

  // Usage and activity reflect what happened.
  await new Promise((r) => setTimeout(r, 300));
  await page.getByRole("link", { name: "Usage" }).click();
  await page.getByRole("heading", { name: "API requests" }).waitFor();
  await page.locator(".chart svg").first().waitFor();
  await shot(page, "usage");
  await page.getByRole("button", { name: "Table" }).click();
  await page.getByRole("columnheader", { name: "Cloud searches" }).waitFor();

  await page.getByRole("link", { name: "Activity" }).click();
  await page.getByText("Created an API key").first().waitFor();
  await page.getByText("collection.import").waitFor();

  await page.getByRole("link", { name: "Overview" }).click();
  await page.getByText("How your app connects").waitFor();
  await shot(page, "overview");

  // Project list.
  await page.goto(base + "/");
  await page.getByRole("link", { name: /Trailgear Shop/ }).waitFor();
  await shot(page, "projects");

  // Sign out and back in.
  await page.getByRole("button", { name: /Asha Patel/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByRole("heading", { name: "Welcome back" }).waitFor();
  await page.getByLabel("Email").fill("asha@trailgear.test");
  await page.getByLabel("Password").fill("wrong password here");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("alert").waitFor();
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Welcome, Asha" }).waitFor();

  assert.deepEqual(errors, []);
  await ctx.close();
});

test("password reset by email", async () => {
  const page = await browser.newPage();
  await page.goto(base + "/forgot-password");
  await page.getByLabel("Email").fill("asha@trailgear.test");
  await page.getByRole("button", { name: "Send reset link" }).click();
  await page.getByText("a reset link is on its way").waitFor();
  const link = await lastLink("reset-password");
  assert.ok(link);
  await page.goto(link);
  await page.getByLabel("New password").fill("a brand new passphrase");
  await page.getByRole("button", { name: "Save password" }).click();
  await page.getByText("Your password was changed").waitFor();
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByLabel("Email").fill("asha@trailgear.test");
  await page.getByLabel("Password").fill("a brand new passphrase");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Welcome, Asha" }).waitFor();
  await page.close();
});

test("works on a phone: menu drawer, dark mode, installable", async () => {
  const { devices } = require("playwright");
  const ctx = await browser.newContext({ ...devices["Pixel 7"], colorScheme: "dark" });
  const page = await ctx.newPage();
  await page.goto(base + "/login");
  await page.getByLabel("Email").fill("asha@trailgear.test");
  await page.getByLabel("Password").fill("a brand new passphrase");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("link", { name: /Trailgear Shop/ }).click();
  await page.getByText("How your app connects").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  await shot(page, "mobile-overview");
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("link", { name: "Collections" }).click();
  await page.getByRole("cell", { name: /products/ }).waitFor();
  await shot(page, "mobile-collections");
  // PWA: manifest and service worker are served.
  const manifest = await (await fetch(base + "/manifest.webmanifest")).json();
  assert.equal(manifest.display, "standalone");
  assert.equal((await fetch(base + "/sw.js")).status, 200);
  assert.equal((await fetch(base + "/icon-512.png")).status, 200);
  const sw = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return !!reg.active;
  });
  assert.ok(sw, "service worker active");
  await ctx.close();
});
