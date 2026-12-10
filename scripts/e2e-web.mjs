// End-to-end test of the browser demo with Playwright (Chromium).
//
//   ./scripts/build-wasm.sh
//   (cd web && python3 -m http.server 8765) &
//   node scripts/e2e-web.mjs [http://127.0.0.1:8765] [screenshot-dir] [native.qdb]
//
// Fails (exit code 1) on any assertion error, uncaught page error or console error.
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";

// require() honours NODE_PATH, so a globally installed Playwright works too.
const { chromium } = createRequire(import.meta.url)("playwright");

const url = process.argv[2] ?? "http://127.0.0.1:8765";
const shots = process.argv[3] ?? "docs/screenshots";
const nativeFile = process.argv[4];
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 });
const problems = [];
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
page.on("console", (m) => m.type() === "error" && problems.push(`console error: ${m.text()}`));

const step = (name) => console.log(`• ${name}`);

try {
  step("page loads and WebAssembly starts");
  await page.goto(url);
  await page.getByText("WebAssembly ✓").waitFor();
  await page.getByText("SIMD: wasm-simd128").waitFor();

  step("sample dataset indexes and search returns ranked results");
  await page.click("#load-sample");
  await page.locator("#data-status.ok").waitFor();
  await page.fill("#query", "searching vectors on small devices");
  await page.press("#query", "Enter");
  await page.locator("#results .result").first().waitFor();
  const top = await page.locator("#results .result .text").allTextContents();
  assert.equal(top.length, 5);
  assert.match(top[0], /vector|nearest neighbour|Raspberry Pi/i, "most relevant document ranks first");
  await page.screenshot({ path: `${shots}/01-search.png`, fullPage: true });

  step("metadata filter restricts results");
  await page.click("#filter-box summary");
  await page.selectOption("#f-category", "health");
  await page.fill("#f-year-min", "2020");
  await page.fill("#query", "sleep and exercise for a healthy body");
  await page.press("#query", "Enter");
  await page.waitForFunction(() => document.querySelector("#filter-json").value.includes("health"));
  await page.waitForTimeout(300);
  const metas = await page.locator("#results .meta").allTextContents();
  assert.ok(metas.length > 0, "filtered search returns results");
  for (const m of metas) {
    assert.match(m, /category: health/);
    const year = Number(m.match(/year: (\d+)/)[1]);
    assert.ok(year >= 2020, `year ${year} passes the filter`);
  }
  await page.screenshot({ path: `${shots}/02-filtered-search.png`, fullPage: true });

  step("invalid filter shows an error instead of crashing");
  await page.fill("#filter-json", '{"year": {"$regex": "x"}}');
  await page.locator("#filter-error", { hasText: "unknown operator" }).waitFor();
  await page.fill("#filter-json", "{}");

  step("benchmark runs and reports recall");
  await page.click('.tab[data-tab="bench"]');
  await page.fill("#b-n", "20000");
  await page.fill("#b-dim", "128");
  await page.click("#b-run");
  await page.locator("#b-status.ok").waitFor({ timeout: 300_000 });
  const recalls = await page.locator("#b-table tbody tr td:nth-child(2)").allTextContents();
  assert.equal(recalls.length, 5);
  const best = Math.max(...recalls.map(Number));
  assert.ok(best > 0.9, `best recall ${best}`);
  await page.screenshot({ path: `${shots}/03-benchmark.png`, fullPage: true });

  step("save to IndexedDB and load back");
  await page.click('.tab[data-tab="storage"]');
  await page.click("#s-save");
  await page.locator("#s-status.ok", { hasText: "Saved" }).waitFor();
  await page.reload();
  await page.getByText("WebAssembly ✓").waitFor();
  await page.click('.tab[data-tab="storage"]');
  await page.click("#s-load");
  await page.locator("#s-status.ok", { hasText: "Loaded 60 records" }).waitFor();

  if (nativeFile) {
    step("open a .qdb file written by the native Rust library");
    await page.setInputFiles("#s-open", nativeFile);
    await page.locator("#s-status.ok", { hasText: "Opened" }).waitFor();
    await page.screenshot({ path: `${shots}/04-storage.png`, fullPage: true });
    await page.click('.tab[data-tab="search"]');
    await page.fill("#query", "safe concurrent programming");
    await page.press("#query", "Enter");
    await page.locator("#results .result").first().waitFor();
    const first = await page.locator("#results .result .text").first().textContent();
    assert.match(first, /Rust/);
  } else {
    await page.screenshot({ path: `${shots}/04-storage.png`, fullPage: true });
  }

  step("mobile layout");
  await page.setViewportSize({ width: 400, height: 860 });
  await page.click('.tab[data-tab="search"]');
  await page.locator("#results .result").first().scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollTo(0, document.querySelector("#search-form").getBoundingClientRect().top + window.scrollY - 16));
  await page.screenshot({ path: `${shots}/05-mobile.png`, fullPage: false });

  assert.deepEqual(problems, [], "no console or page errors");
  console.log("\nAll browser checks passed ✓");
} catch (e) {
  console.error(e);
  if (problems.length) console.error(problems.join("\n"));
  await page.screenshot({ path: `${shots}/failure.png`, fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
