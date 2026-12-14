// Renders the intro video from scripts/intro-scene.html:
//   src/assets/media/quanta-intro.mp4 (1280x720, H.264, no audio), quanta-intro.webm (VP9) and quanta-intro-poster.jpg
// Needs ffmpeg with libx264 and Playwright's Chromium.   node scripts/render-video.mjs
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");

const HERE = new URL("..", import.meta.url).pathname;
const OUT = HERE + "src/assets/media/";
const FPS = 30;
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
await page.goto("file://" + HERE + "scripts/intro-scene.html");
const duration = await page.evaluate(() => window.DURATION);

const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-i", "-",
  "-c:v", "libx264", "-preset", "slow", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", OUT + "quanta-intro.mp4"], { stdio: ["pipe", "inherit", "inherit"] });
const frames = Math.round(duration * FPS);
for (let i = 0; i < frames; i++) {
  await page.evaluate((t) => window.render(t), i / FPS);
  const buf = await page.screenshot({ type: "jpeg", quality: 92 });
  if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
  if (i % 150 === 0) process.stdout.write(`frame ${i}/${frames}\n`);
}
ff.stdin.end();
await new Promise((r, j) => ff.on("close", (c) => (c === 0 ? r() : j(new Error("ffmpeg failed")))));

// WebM (VP9) as well: browsers without H.264 (some Linux builds) play this one.
await new Promise((r, j) => spawn("ffmpeg", ["-y", "-loglevel", "error", "-i", OUT + "quanta-intro.mp4", "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "38", "-row-mt", "1", "-deadline", "good", "-an", OUT + "quanta-intro.webm"], { stdio: "inherit" })
  .on("close", (c) => (c === 0 ? r() : j(new Error("ffmpeg (webm) failed")))));

await page.evaluate(() => window.render(15.6));
await page.screenshot({ path: OUT + "quanta-intro-poster.jpg", type: "jpeg", quality: 85 });
await browser.close();
console.log("wrote src/assets/media/quanta-intro.mp4 and quanta-intro-poster.jpg");
