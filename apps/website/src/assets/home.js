// Home page animations. Everything pauses off screen and stays still for prefers-reduced-motion.
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = (id) => document.getElementById(id);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Calls cb(true/false) as the element enters or leaves the viewport. */
function onVisible(el, cb, threshold = 0.15) {
  if (!el) return;
  if (!("IntersectionObserver" in window)) return cb(true);
  new IntersectionObserver((es) => es.forEach((e) => cb(e.isIntersecting)), { threshold }).observe(el);
}

// ------------------------------------------------------------------ vector-space background
// Points drift like documents in an embedding space. Every few seconds a query appears and links
// to its nearest neighbours: what a vector search does.
(() => {
  const canvas = $("space");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0, dpr = 1, pts = [], query = null, running = false, last = 0, nextQuery = 800, color = "#4f46e5", dark = false;

  const readColors = () => {
    dark = document.documentElement.dataset.theme === "dark";
    color = css("--accent") || "#4f46e5";
  };
  const rgba = (hex, a) => {
    const n = parseInt(hex.replace("#", ""), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  };
  const resize = () => {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = r.width;
    h = r.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.max(36, Math.min(130, Math.round((w * h) / 9500)));
    pts = Array.from({ length: n }, () => ({
      x: Math.random() * w, y: Math.random() * h, z: 0.35 + Math.random() * 0.65,
      vx: (Math.random() - 0.5) * 0.12, vy: (Math.random() - 0.5) * 0.12, glow: 0,
    }));
  };
  const spawnQuery = () => {
    // Bias toward the middle and right, behind the phone and away from the headline.
    const x = w * (0.35 + Math.random() * 0.6), y = h * (0.15 + Math.random() * 0.7);
    const near = pts.map((p, i) => ({ i, d: Math.hypot(p.x - x, p.y - y) })).sort((a, b) => a.d - b.d).slice(0, 6);
    query = { x, y, t: 0, near };
  };
  const draw = (dt) => {
    ctx.clearRect(0, 0, w, h);
    const link = Math.min(140, Math.max(90, w / 12));
    for (const p of pts) {
      p.x += p.vx * dt * 0.06; p.y += p.vy * dt * 0.06;
      if (p.x < -20) p.x = w + 20; else if (p.x > w + 20) p.x = -20;
      if (p.y < -20) p.y = h + 20; else if (p.y > h + 20) p.y = -20;
      p.glow = Math.max(0, p.glow - dt / 1600);
    }
    ctx.lineWidth = 1;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      for (let j = i + 1; j < pts.length; j++) {
        const b = pts[j], d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d < link) {
          ctx.strokeStyle = rgba(color, (1 - d / link) * (dark ? 0.16 : 0.11) * Math.min(a.z, b.z));
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        }
      }
    }
    if (query) {
      query.t += dt;
      const fade = query.t < 2400 ? 1 : Math.max(0, 1 - (query.t - 2400) / 700);
      query.near.forEach(({ i }, k) => {
        const p = pts[i], start = 250 + k * 140;
        if (query.t < start) return;
        const prog = Math.min(1, (query.t - start) / 260);
        p.glow = Math.max(p.glow, fade);
        ctx.strokeStyle = rgba(color, 0.55 * fade);
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(query.x, query.y);
        ctx.lineTo(query.x + (p.x - query.x) * prog, query.y + (p.y - query.y) * prog); ctx.stroke();
      });
      const r = 6 + Math.min(1, query.t / 500) * 26;
      ctx.strokeStyle = rgba(color, 0.35 * fade * (1 - Math.min(1, query.t / 1200)));
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(query.x, query.y, r, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = rgba(color, 0.9 * fade);
      ctx.beginPath(); ctx.arc(query.x, query.y, 4.5, 0, Math.PI * 2); ctx.fill();
      if (fade === 0) query = null;
    }
    for (const p of pts) {
      const s = 1.2 + p.z * 1.8 + p.glow * 2.5;
      if (p.glow > 0.01) {
        ctx.fillStyle = rgba(color, 0.18 * p.glow);
        ctx.beginPath(); ctx.arc(p.x, p.y, s * 3.2, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = rgba(color, (dark ? 0.35 : 0.28) * p.z + 0.5 * p.glow);
      ctx.beginPath(); ctx.arc(p.x, p.y, s, 0, Math.PI * 2); ctx.fill();
    }
  };
  const frame = (t) => {
    if (!running) return;
    const dt = Math.min(50, t - (last || t));
    last = t;
    nextQuery -= dt;
    if (nextQuery <= 0 && !query) { spawnQuery(); nextQuery = 3200; }
    draw(dt);
    requestAnimationFrame(frame);
  };
  const start = () => { if (!running && !reduced && !document.hidden) { running = true; last = 0; requestAnimationFrame(frame); } };
  readColors();
  resize();
  new MutationObserver(readColors).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  let rt;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { resize(); if (reduced) { spawnQuery(); query.t = 2000; draw(0); } }, 150); });
  if (reduced) { spawnQuery(); query.t = 2000; draw(0); return; }
  onVisible(canvas, (v) => (v ? start() : (running = false)), 0);
  document.addEventListener("visibilitychange", () => (document.hidden ? (running = false) : start()));
})();

// ------------------------------------------------------------------ phone: typing and results
(() => {
  const q = $("ph-q"), box = $("ph-results"), meta = $("ph-meta"), mode = $("ph-mode"), chip = $("chip-ms");
  if (!q || reduced) return;
  const C = { a: "#6d63ff", b: "#22b8a0", c: "#f0a540", d: "#e2557a", e: "#3b82f6", f: "#8b5cf6" };
  const scenes = [
    { q: "boots for wet hikes", offline: true, items: [["Trailblazer Hiking Boots", "Waterproof · ankle support", "$129", C.a], ["Rain Boots", "Waterproof rubber", "$49", C.b], ["Merino Hiking Socks", "Stay dry, no odor", "$19", C.c], ["Packable Rain Jacket", "Waterproof shell", "$99", C.d]] },
    { q: "something warm for camping", offline: true, items: [["Down Sleeping Bag", "Comfort to −5 °C", "$189", C.e], ["Insulated Parka", "Hooded, windproof", "$240", C.f], ["Merino Base Layer", "Warm, breathable", "$79", C.c], ["Fleece Camp Blanket", "Packs small", "$39", C.b]] },
    { q: "gift for a cyclist", offline: false, items: [["Bike Light Set", "USB rechargeable", "$35", C.a], ["Cycling Gloves", "Padded palms", "$29", C.d], ["Insulated Bottle", "Keeps cold 24 h", "$25", C.b], ["Saddle Bag", "Fits a spare tube", "$42", C.e]] },
  ];
  let i = 0, alive = false, busy = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rowHtml = ([name, sub, price, color]) => {
    const row = document.createElement("div");
    row.className = "row";
    const t = Object.assign(document.createElement("span"), { className: "t", textContent: name[0] });
    t.style.background = color;
    const mid = document.createElement("div");
    mid.append(Object.assign(document.createElement("b"), { textContent: name }), Object.assign(document.createElement("span"), { textContent: sub }));
    row.append(t, mid, Object.assign(document.createElement("span"), { className: "p", textContent: price }));
    return row;
  };
  async function play() {
    if (busy) return;
    busy = true;
    while (alive) {
      await sleep(2600);
      if (!alive) break;
      const s = scenes[(i = (i + 1) % scenes.length)];
      for (const r of box.children) r.classList.remove("show");
      while (q.textContent.length) { q.textContent = q.textContent.slice(0, -1); await sleep(22); }
      mode.textContent = s.offline ? "✈ Airplane mode" : "▮▮▮ 5G";
      mode.classList.toggle("off", s.offline);
      meta.textContent = "";
      for (const ch of s.q) { q.textContent += ch; await sleep(55 + Math.random() * 60); }
      const ms = (0.8 + Math.random() * 1.2).toFixed(1);
      meta.textContent = `● ${s.offline ? "Offline" : "Online"} · searched 4,812 products on this phone · ${ms} ms`;
      if (chip) chip.textContent = `${ms} ms`;
      box.replaceChildren(...s.items.map(rowHtml));
      [...box.children].forEach((r, k) => { r.style.setProperty("--d", `${k * 0.07}s`); requestAnimationFrame(() => requestAnimationFrame(() => r.classList.add("show"))); });
    }
    busy = false;
  }
  onVisible($("phone"), (v) => { alive = v; if (v) play(); });
})();

// ------------------------------------------------------------------ how it works
(() => {
  const boxEl = $("how-box"), svg = $("diagram");
  if (!boxEl || !svg) return;
  const steps = [...boxEl.querySelectorAll(".step")];
  const wires = ["w0", "w1", "w2", "w3"].map($);
  const packets = $("packets");
  const DUR = 5000;
  let cur = 0, timer = null, visible = false, hovering = false, anim = 0, packetPaths = [];
  const NS = "http://www.w3.org/2000/svg";

  const set = (n) => {
    cur = n;
    steps.forEach((s, k) => {
      s.classList.toggle("on", k === n);
      s.setAttribute("aria-selected", String(k === n));
      s.style.setProperty("--dur", `${DUR}ms`);
      const bar = s.querySelector(".prog");
      bar.style.animation = "none";
      void bar.offsetWidth; // restart the progress animation
      bar.style.animation = "";
    });
    $("n-src").classList.toggle("hl", n === 0);
    $("n-core").classList.toggle("hl", n === 1);
    $("n-phones").classList.toggle("hl", n >= 2);
    wires.forEach((w, k) => {
      w.classList.toggle("live", (n === 0 && k === 0) || (n === 1 && k === 0) || (n === 2 && k > 0));
      w.classList.toggle("cut", n === 3 && k > 0);
    });
    $("b-search").classList.toggle("on", n === 3);
    $("b-offline").classList.toggle("on", n === 3);
    packetPaths = n === 0 ? [wires[0]] : n === 2 ? wires.slice(1) : [];
    packets.replaceChildren();
    if (!reduced) {
      for (const p of packetPaths) for (let k = 0; k < 3; k++) {
        const c = document.createElementNS(NS, "circle");
        c.setAttribute("r", "5");
        c.setAttribute("class", "packet");
        c.dataset.offset = String(k / 3);
        c.pathEl = p;
        packets.append(c);
      }
    }
  };
  const tick = (t) => {
    for (const c of packets.children) {
      const len = c.pathEl.getTotalLength();
      const f = ((t / 1600 + Number(c.dataset.offset)) % 1);
      const pt = c.pathEl.getPointAtLength(f * len);
      c.setAttribute("cx", pt.x); c.setAttribute("cy", pt.y);
      c.setAttribute("opacity", String(Math.sin(f * Math.PI)));
    }
    if (visible) anim = requestAnimationFrame(tick);
  };
  const schedule = () => {
    clearTimeout(timer);
    if (reduced || !visible || hovering) return;
    timer = setTimeout(() => { set((cur + 1) % steps.length); schedule(); }, DUR);
  };
  steps.forEach((s, k) => s.addEventListener("click", () => { set(k); schedule(); }));
  boxEl.addEventListener("pointerenter", () => { hovering = true; boxEl.classList.add("paused"); clearTimeout(timer); });
  boxEl.addEventListener("pointerleave", () => { hovering = false; boxEl.classList.remove("paused"); set(cur); schedule(); });
  if (reduced) boxEl.classList.add("paused");
  set(0);
  onVisible(boxEl, (v) => {
    visible = v;
    cancelAnimationFrame(anim);
    if (v) { if (!reduced) anim = requestAnimationFrame(tick); set(cur); schedule(); } else clearTimeout(timer);
  });
})();

// ------------------------------------------------------------------ cloud vs device race
(() => {
  const race = $("race");
  if (!race) return;
  const SLOW = 5; // the animation runs 5× slower than real time, or the cloud bar would be a blink
  const run = () => {
    for (const bar of race.querySelectorAll(".track i")) {
      const res = bar.closest(".race-row").querySelector(".res");
      const ms = Number(bar.dataset.ms);
      const dur = reduced ? 0 : Math.min(ms * SLOW, 3200);
      bar.style.transition = "none";
      bar.style.width = "0";
      bar.style.background = "";
      res.textContent = "–";
      void bar.offsetWidth;
      bar.style.transition = `width ${dur}ms linear`;
      bar.style.width = "100%";
      setTimeout(() => {
        res.textContent = res.dataset.label;
        if (bar.dataset.fail !== undefined) bar.style.background = "#d12d4f";
      }, dur + 40);
    }
  };
  let done = false;
  onVisible(race, (v) => { if (v && !done) { done = true; run(); } }, 0.35);
  $("race-replay")?.addEventListener("click", run);
  const note = race.querySelector("p.small");
  if (note && !reduced) note.append(" The bars are shown 5× slower than real time.");
})();

// ------------------------------------------------------------------ count-up numbers
for (const el of document.querySelectorAll("[data-count]")) {
  const to = Number(el.dataset.count), prefix = el.dataset.prefix ?? "", from = parseInt(prefix) || 0;
  if (reduced || to === 0) continue;
  let started = false;
  onVisible(el, (v) => {
    if (!v || started) return;
    started = true;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 1200), e = 1 - Math.pow(1 - k, 3);
      el.textContent = prefix + Math.round(from + (to - from) * e);
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, 0.6);
}

// ------------------------------------------------------------------ intro video
(() => {
  const video = $("intro-video"), btn = $("video-play");
  if (!video || !btn) return;
  let userStarted = false;
  const showButton = (show) => (btn.hidden = !show);
  btn.addEventListener("click", () => {
    userStarted = true;
    video.controls = true;
    video.currentTime = 0;
    video.play().catch(() => {});
  });
  video.addEventListener("play", () => showButton(false));
  video.addEventListener("pause", () => { if (!userStarted) showButton(true); });
  // Play silently when scrolled into view, like a moving picture; pause when out of view.
  onVisible(video, (v) => {
    if (reduced) return;
    if (v && video.paused) video.play().catch(() => {});
    else if (!v && !video.paused && !userStarted) video.pause();
  }, 0.5);
})();
