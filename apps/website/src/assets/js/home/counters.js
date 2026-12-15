// Numbers count up when they scroll into view.
import { $, reduced, onVisible } from "../lib.js";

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
