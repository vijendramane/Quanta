// Renders src/assets/og.png (1200x630), the image shown when the site is shared on social media.
//   node scripts/render-og.mjs
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");

const HERE = new URL("..", import.meta.url).pathname;
const cfg = JSON.parse(readFileSync(HERE + "site.config.json", "utf8"));
const icon = readFileSync(HERE + "src/assets/icon.svg", "utf8");

const html = `<!doctype html><html><head><style>
  * { box-sizing: border-box; margin: 0 }
  body { width: 1200px; height: 630px; font-family: "Inter", "Segoe UI", system-ui, sans-serif; color: #fff;
    background: radial-gradient(700px 420px at 80% 0%, rgba(124,108,255,.75), transparent 60%), radial-gradient(600px 400px at 100% 100%, rgba(56,189,248,.35), transparent 60%), radial-gradient(500px 300px at 0% 100%, rgba(94,234,212,.18), transparent 60%), #05060e;
    padding: 72px 80px; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden; position: relative }
  .brand { display: flex; align-items: center; gap: 18px; font-size: 40px; font-weight: 700; letter-spacing: -0.02em }
  .brand svg { width: 64px; height: 64px }
  .g { background: linear-gradient(95deg, #c4b5fd, #818cf8 30%, #38bdf8 65%, #5eead4); -webkit-background-clip: text; background-clip: text; color: transparent }
  h1 { font-size: 66px; line-height: 1.06; letter-spacing: -0.03em; font-weight: 800; max-width: 760px }
  p { font-size: 28px; color: #c7d2fe; margin-top: 22px; max-width: 700px; line-height: 1.35 }
  .pills { display: flex; gap: 14px }
  .pill { border: 1.5px solid rgba(199,210,254,.45); border-radius: 999px; padding: 10px 22px; font-size: 22px; color: #e0e7ff }
  .phone { position: absolute; right: 80px; top: 120px; width: 250px; height: 430px; border-radius: 36px; background: #0f0d2e;
    border: 2px solid rgba(255,255,255,.18); padding: 26px 18px; box-shadow: 0 30px 80px rgba(0,0,0,.45) }
  .search { height: 44px; border-radius: 12px; background: rgba(255,255,255,.1); display: flex; align-items: center; padding: 0 14px; font-size: 16px; color: #c7d2fe }
  .row { margin-top: 14px; height: 54px; border-radius: 12px; background: rgba(255,255,255,.06); padding: 10px 12px }
  .row b { display: block; height: 10px; width: 70%; background: rgba(255,255,255,.55); border-radius: 5px }
  .row i { display: block; height: 8px; width: 45%; background: rgba(199,210,254,.35); border-radius: 4px; margin-top: 10px }
  .badge { position: absolute; bottom: 22px; left: 18px; right: 18px; text-align: center; font-size: 15px; color: #a5b4fc }
</style></head><body>
  <div class="brand">${icon}<span>${cfg.name}</span></div>
  <div><h1>Instant AI search.<br><span class="g">Even offline.</span></h1>
  <p>Smart, private search inside your app, on every user’s device.</p></div>
  <div class="pills"><span class="pill">Millisecond search</span><span class="pill">Works offline</span><span class="pill">Open source</span></div>
  <div class="phone"><div class="search">waterproof boots</div>
    <div class="row"><b></b><i></i></div><div class="row"><b style="width:60%"></b><i></i></div><div class="row"><b style="width:76%"></b><i></i></div><div class="row"><b style="width:52%"></b><i></i></div>
    <div class="badge">0 network requests</div></div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html);
await page.screenshot({ path: HERE + "src/assets/og.png" });
await browser.close();
console.log("wrote src/assets/og.png");
