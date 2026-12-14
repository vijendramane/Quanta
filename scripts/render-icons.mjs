// Renders the SVG app icon to the PNG sizes PWAs and app stores need.
// Usage: node scripts/render-icons.mjs <icon.svg> <out-dir>
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const [svgPath, outDir] = process.argv.slice(2);
const svg = await readFile(svgPath, "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
for (const [name, size, pad] of [["icon-192.png", 192, 0], ["icon-512.png", 512, 0], ["icon-512-maskable.png", 512, 0.12], ["apple-touch-icon.png", 180, 0]]) {
  await page.setViewportSize({ width: size, height: size });
  const inner = Math.round(size * (1 - pad * 2));
  await page.setContent(
    `<body style="margin:0;background:#4f46e5;display:grid;place-items:center;width:${size}px;height:${size}px">
     <div style="width:${inner}px;height:${inner}px">${svg.replace("<svg ", `<svg width="${inner}" height="${inner}" `)}</div></body>`,
  );
  await page.screenshot({ path: join(outDir, name), omitBackground: false });
}
await browser.close();
console.log("icons written to", outDir);
