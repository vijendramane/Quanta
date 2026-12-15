// How it works: four steps that play in turn, with data packets moving through the diagram.
import { $, reduced, onVisible } from "../lib.js";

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
