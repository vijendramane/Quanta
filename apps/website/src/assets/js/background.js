// The moving background behind every page: flowing light rendered on the GPU (WebGL).
//
// A fragment shader warps layered noise into slow ribbons of violet, blue and cyan. It drifts
// with time, shifts as you scroll and leans toward the pointer. It renders at a reduced
// resolution (it is soft by nature), at most ~45 frames a second, and stops when the tab is
// hidden. With prefers-reduced-motion it draws one still frame. Without WebGL the CSS
// gradient underneath stays.
//
// <html data-bg="hero|calm|quiet"> sets the strength: full on the home page, softer on
// content pages and faint behind the documentation.

const canvas = document.getElementById("bg-gl");
const root = document.documentElement;
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

const VERT = `attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;
const FRAG = `
precision mediump float;
uniform vec2 uRes;
uniform float uTime;
uniform vec2 uMouse;
uniform float uScroll;
uniform float uDark;
uniform float uStrength;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 r = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = r * p * 2.03; a *= 0.5; }
  return v;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  p.y += uScroll * 0.35;
  float t = uTime * 0.035;

  // Domain warping: noise displaced by noise, twice. This makes the ribbons fold and flow.
  vec2 q = vec2(fbm(p * 1.3 + vec2(0.0, t)), fbm(p * 1.3 + vec2(5.2, 1.3) - t));
  vec2 w = vec2(fbm(p * 1.5 + 2.2 * q + vec2(1.7, 9.2) + t * 1.4), fbm(p * 1.5 + 2.2 * q + vec2(8.3, 2.8) - t * 1.1));
  float f = fbm(p * 1.15 + 2.4 * w + (uMouse - 0.5) * 0.25);

  vec3 violet = vec3(0.45, 0.33, 1.0);
  vec3 blue   = vec3(0.24, 0.52, 1.0);
  vec3 cyan   = vec3(0.13, 0.86, 0.90);
  vec3 pink   = vec3(0.93, 0.32, 0.72);
  vec3 col = mix(violet, blue, smoothstep(0.2, 0.8, q.x));
  col = mix(col, cyan, smoothstep(0.45, 0.95, w.y) * 0.85);
  col = mix(col, pink, smoothstep(0.62, 0.98, q.y * w.x * 1.6) * 0.55);

  float ribbons = smoothstep(0.3, 0.85, f) * (0.6 + 0.4 * smoothstep(0.3, 0.9, length(q)));
  // Aurora curtains: two bright bands that wave across the upper part of the screen.
  float y1 = p.y - 0.28 - 0.16 * sin(p.x * 1.7 + w.x * 3.2 + t * 6.0);
  float y2 = p.y - 0.02 - 0.22 * sin(p.x * 1.1 - q.y * 2.6 - t * 4.5 + 1.7);
  float bands = exp(-y1 * y1 * 26.0) * (0.55 + 0.45 * f) + 0.7 * exp(-y2 * y2 * 18.0) * smoothstep(0.35, 0.75, w.x);
  float top = mix(0.35, 1.0, smoothstep(0.0, 0.95, uv.y));     // brighter near the top
  float k = (ribbons * 0.75 + bands * 0.85) * top * uStrength;

  // A soft light where the pointer is.
  vec2 m = (uMouse - 0.5) * vec2(uRes.x / uRes.y, 1.0);
  float glow = exp(-dot(p - m, p - m) * 3.5) * 0.16 * uStrength;

  vec3 darkBase = vec3(0.018, 0.022, 0.055);
  vec3 lightBase = vec3(0.984, 0.984, 0.996);
  vec3 dark = darkBase + col * (k * 1.15 + glow) + vec3(1.0) * pow(k, 3.0) * 0.18;
  vec3 light = mix(lightBase, mix(lightBase, col, 0.5), clamp(k * 0.75 + glow * 0.5, 0.0, 1.0));
  vec3 c = mix(light, dark, uDark);

  // Vignette and a touch of dithering against banding.
  c *= mix(1.0, 1.0 - 0.32 * length(uv - vec2(0.5, 0.6)), uDark);
  c += (hash(gl_FragCoord.xy + uTime) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;

function start() {
  if (!canvas) return;
  const gl = canvas.getContext("webgl", { antialias: false, alpha: false, depth: false, powerPreference: "low-power", preserveDrawingBuffer: false });
  if (!gl) return;
  const shader = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
  };
  const vs = shader(gl.VERTEX_SHADER, VERT), fs = shader(gl.FRAGMENT_SHADER, FRAG);
  if (!vs || !fs) return;
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "p");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const u = Object.fromEntries(["uRes", "uTime", "uMouse", "uScroll", "uDark", "uStrength"].map((n) => [n, gl.getUniformLocation(prog, n)]));

  const STRENGTH = { hero: 1, calm: 0.62, quiet: 0.3 };
  const base = STRENGTH[root.dataset.bg] ?? STRENGTH.calm;
  const mouse = { x: 0.5, y: 0.65, tx: 0.5, ty: 0.65 };
  let dark = root.dataset.theme !== "light" ? 1 : 0, darkTarget = dark;
  let scroll = 0, raf = 0, last = 0, t0 = performance.now() - 20000 * Math.random();

  // Adaptive quality: the image is soft, so a fraction of the screen's resolution looks the same and
  // costs far less. If the device can't keep up (weak GPU, or software rendering), step down the
  // resolution, then the frame rate, then hold a still frame, so scrolling always stays smooth.
  const LEVELS = [
    { scale: 1, every: 22 },
    { scale: 0.66, every: 26 },
    { scale: 0.45, every: 40 },
    { scale: 0.45, every: Infinity },
  ];
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
  let level = /swiftshader|llvmpipe|software|basic render/i.test(renderer) ? 2 : 0;
  const deltas = [];
  const resize = () => {
    const scale = Math.min(devicePixelRatio || 1, 2) * (innerWidth < 700 ? 0.33 : 0.45) * LEVELS[level].scale;
    canvas.width = Math.max(1, Math.round(innerWidth * scale));
    canvas.height = Math.max(1, Math.round(innerHeight * scale));
    gl.viewport(0, 0, canvas.width, canvas.height);
  };
  const draw = (now) => {
    mouse.x += (mouse.tx - mouse.x) * 0.04;
    mouse.y += (mouse.ty - mouse.y) * 0.04;
    dark += (darkTarget - dark) * 0.12;
    const s = scrollY / Math.max(1, innerHeight);
    scroll += (s - scroll) * 0.08;
    // On the home page the hero gets the full effect; it settles as you read further down.
    const strength = root.dataset.bg === "hero" ? base * (1 - Math.min(0.4, s * 0.3)) : base;
    gl.uniform2f(u.uRes, canvas.width, canvas.height);
    gl.uniform1f(u.uTime, (now - t0) / 1000);
    gl.uniform2f(u.uMouse, mouse.x, mouse.y);
    gl.uniform1f(u.uScroll, scroll);
    gl.uniform1f(u.uDark, dark);
    gl.uniform1f(u.uStrength, strength);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  let prev = 0;
  const loop = (now) => {
    raf = requestAnimationFrame(loop);
    // Watch the page's real frame rate (scrolling and everything else included).
    if (prev && now - prev < 500) deltas.push(now - prev);
    prev = now;
    if (deltas.length >= 45) {
      const median = deltas.sort((a, b) => a - b)[deltas.length >> 1];
      deltas.length = 0;
      if (median > 24 && level < LEVELS.length - 1) {
        level++;
        resize();
        draw(now);
      }
    }
    if (now - last < LEVELS[level].every) return; // about 45 fps is plenty for slow motion
    last = now;
    draw(now);
  };
  const run = () => {
    cancelAnimationFrame(raf);
    if (reduced || document.hidden) return;
    raf = requestAnimationFrame(loop);
  };

  resize();
  draw(performance.now());
  root.classList.add("bg-live");
  addEventListener("resize", () => { resize(); draw(performance.now()); });
  addEventListener("pointermove", (e) => { mouse.tx = e.clientX / innerWidth; mouse.ty = 1 - e.clientY / innerHeight; }, { passive: true });
  if (reduced) addEventListener("scroll", () => { scroll = scrollY / innerHeight; draw(performance.now()); }, { passive: true });
  document.addEventListener("visibilitychange", run);
  new MutationObserver(() => {
    darkTarget = root.dataset.theme !== "light" ? 1 : 0;
    if (reduced) { dark = darkTarget; draw(performance.now()); }
  }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); cancelAnimationFrame(raf); root.classList.remove("bg-live"); });
  run();
}

try {
  start();
} catch {
  // The CSS gradient underneath is the fallback; the page works the same without the effect.
}
