// The hero's "embedding orb": a slowly turning sphere of points, coloured by topic clusters,
// the way documents sit in a vector space. Every few seconds a query appears just above the
// surface and links to its nearest neighbours: what a vector search does.
//
// Points facing the viewer are drawn fainter than the rim, so the headline in front stays readable.
import { $, reduced, onVisible } from "../lib.js";

const canvas = $("orb");
if (canvas) {
  const ctx = canvas.getContext("2d");
  const root = document.documentElement;
  const PALETTE = {
    dark: [[139, 123, 255], [90, 162, 255], [47, 217, 230], [236, 91, 180], [167, 139, 250]],
    light: [[91, 76, 240], [37, 99, 235], [8, 145, 178], [219, 39, 119], [124, 58, 237]],
  };
  let w = 0, h = 0, dpr = 1, R = 0, cx = 0, cy = 0;
  let pts = [], rotY = 0, tilt = 0.32, query = null, nextQuery = 1200, running = false, last = 0;
  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };

  const isDark = () => root.dataset.theme !== "light";

  const build = () => {
    const n = innerWidth < 700 ? 420 : 820;
    // Topic clusters: a point's colour comes from the nearest of a few centres on the sphere.
    const centres = Array.from({ length: 5 }, (_, i) => {
      const a = (i / 5) * Math.PI * 2 + 0.4, b = Math.acos(1 - 2 * ((i * 0.37 + 0.2) % 1));
      return [Math.sin(b) * Math.cos(a), Math.cos(b), Math.sin(b) * Math.sin(a)];
    });
    const golden = Math.PI * (3 - Math.sqrt(5));
    pts = Array.from({ length: n }, (_, i) => {
      const y = 1 - (i / (n - 1)) * 2, r = Math.sqrt(1 - y * y), th = golden * i;
      const jitter = 1 + (Math.random() - 0.5) * 0.09;
      const p = [Math.cos(th) * r * jitter, y * jitter, Math.sin(th) * r * jitter];
      let best = 0, bd = -2;
      centres.forEach((c, k) => { const d = c[0] * p[0] + c[1] * p[1] + c[2] * p[2]; if (d > bd) { bd = d; best = k; } });
      return { p, c: best, size: 0.8 + Math.random() * 1.1, glow: 0, sx: 0, sy: 0, z: 0 };
    });
  };

  const resize = () => {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = r.width; h = r.height;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    R = Math.min(w * 0.4, h * 0.44, 440);
    cx = w / 2; cy = h * (innerWidth < 700 ? 0.42 : 0.5);
  };

  const project = () => {
    const cyR = Math.cos(rotY + pointer.x * 0.25), syR = Math.sin(rotY + pointer.x * 0.25);
    const t = tilt + pointer.y * 0.15, ct = Math.cos(t), st = Math.sin(t);
    for (const q of pts) {
      const [x, y, z] = q.p;
      const x1 = x * cyR + z * syR, z1 = -x * syR + z * cyR;
      const y2 = y * ct - z1 * st, z2 = y * st + z1 * ct;
      const persp = 1 / (1.9 - z2 * 0.5);
      q.sx = cx + x1 * R * persp * 2; q.sy = cy + y2 * R * persp * 2; q.z = z2;
    }
  };

  const spawnQuery = () => {
    // A query lands near the front of the sphere and finds its nearest neighbours there.
    // Only near the left and right edges, away from the headline in the middle.
    const front = pts.filter((q) => q.z > -0.1 && Math.abs(q.sx - cx) > R * 0.88 && Math.abs(q.sy - cy) < R * 0.5);
    if (!front.length) return;
    const seed = front[(Math.random() * front.length) | 0];
    const [a, b, c] = seed.p;
    const near = pts
      .map((q, i) => ({ i, d: (q.p[0] - a) ** 2 + (q.p[1] - b) ** 2 + (q.p[2] - c) ** 2 }))
      .sort((x, y) => x.d - y.d)
      .slice(1, 9);
    query = { seed, near, t: 0, out: [a * 1.22, b * 1.22, c * 1.22] };
  };

  const draw = (dt) => {
    ctx.clearRect(0, 0, w, h);
    const dark = isDark();
    const pal = dark ? PALETTE.dark : PALETTE.light;
    ctx.globalCompositeOperation = dark ? "lighter" : "source-over";
    project();

    // Faint orbit rings give the sphere a sense of volume.
    ctx.lineWidth = 1;
    for (const [rx, ry, a] of [[1.5, 0.34, 0.06], [1.25, 0.2, 0.045]]) {
      ctx.strokeStyle = dark ? `rgba(160,150,255,${a})` : `rgba(80,70,200,${a * 0.9})`;
      ctx.beginPath();
      ctx.ellipse(cx, cy, R * rx, R * ry, -0.18, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Query: a bright point just above the surface, with lines to its neighbours.
    let qx = 0, qy = 0, fade = 0;
    if (query) {
      query.t += dt;
      fade = query.t < 2600 ? Math.min(1, query.t / 300) : Math.max(0, 1 - (query.t - 2600) / 800);
      const s = query.seed;
      const k = 1.22;
      qx = cx + (s.sx - cx) * k; qy = cy + (s.sy - cy) * k;
      query.near.forEach(({ i }, n) => {
        const p = pts[i], start = 300 + n * 110;
        if (query.t < start) return;
        const prog = Math.min(1, (query.t - start) / 280);
        p.glow = Math.max(p.glow, fade);
        const [r, g, b] = pal[p.c];
        ctx.strokeStyle = `rgba(${r},${g},${b},${0.75 * fade})`;
        ctx.lineWidth = 1.3;
        ctx.beginPath(); ctx.moveTo(qx, qy); ctx.lineTo(qx + (p.sx - qx) * prog, qy + (p.sy - qy) * prog); ctx.stroke();
      });
      if (fade <= 0 && query.t > 2600) query = null;
    }

    for (const q of pts) {
      q.glow = Math.max(0, q.glow - dt / 1800);
      const [r, g, b] = pal[q.c];
      // Rim lighting: brighter at the edge of the sphere, faint in the middle and at the back.
      const facing = Math.max(0, q.z);
      const rim = 1 - facing * 0.8;
      const depth = 0.35 + 0.65 * ((q.z + 1) / 2);
      const a = Math.min(1, (dark ? 0.95 : 0.7) * rim * depth + q.glow * 0.9);
      const s = (q.size * 1.5 + q.glow * 2.4) * (0.6 + depth * 0.9);
      if (q.glow > 0.05) {
        ctx.fillStyle = `rgba(${r},${g},${b},${0.22 * q.glow})`;
        ctx.beginPath(); ctx.arc(q.sx, q.sy, s * 4, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = `rgba(${r},${g},${b},${a})`;
      ctx.fillRect(q.sx - s / 2, q.sy - s / 2, s, s);
    }

    if (query && fade > 0) {
      const pulse = (query.t % 1200) / 1200;
      ctx.strokeStyle = dark ? `rgba(255,255,255,${0.5 * fade * (1 - pulse)})` : `rgba(60,50,200,${0.5 * fade * (1 - pulse)})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(qx, qy, 4 + pulse * 22, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = dark ? `rgba(255,255,255,${fade})` : `rgba(60,50,200,${fade})`;
      ctx.beginPath(); ctx.arc(qx, qy, 3.6, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalCompositeOperation = "source-over";
  };

  const frame = (t) => {
    if (!running) return;
    const dt = Math.min(50, t - (last || t));
    last = t;
    rotY += dt * 0.00009;
    pointer.x += (pointer.tx - pointer.x) * 0.03;
    pointer.y += (pointer.ty - pointer.y) * 0.03;
    nextQuery -= dt;
    // On narrow screens the headline fills the width, so the beams would cross it: skip them there.
    if (nextQuery <= 0 && !query && w >= 700) { spawnQuery(); nextQuery = 2400; }
    draw(dt);
    requestAnimationFrame(frame);
  };
  const start = () => {
    if (running || reduced || document.hidden) return;
    running = true; last = 0;
    requestAnimationFrame(frame);
  };
  const still = () => { project(); if (w >= 700) spawnQuery(); if (query) query.t = 1400; draw(0); };

  build();
  resize();
  addEventListener("pointermove", (e) => { pointer.tx = e.clientX / innerWidth - 0.5; pointer.ty = e.clientY / innerHeight - 0.5; }, { passive: true });
  let rt;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { resize(); if (reduced) still(); }, 150); });
  new MutationObserver(() => reduced && still()).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  if (reduced) still();
  else {
    onVisible(canvas, (v) => (v ? start() : (running = false)), 0);
    document.addEventListener("visibilitychange", () => (document.hidden ? (running = false) : start()));
  }
}
