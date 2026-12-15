// Small live details in the feature grid: a sync counter, a latency chart, an offline switch.
import { $, reduced, onVisible } from "../lib.js";

const grid = $("features");
if (grid && !reduced) {
  const ver = $("bt-version"), bars = $("bt-bars"), sw = $("bt-switch"), swLabel = $("bt-switch-label"), last = $("bt-last");
  let v = 1042, timer = 0, tick = 0;
  // Seed the chart with plausible on-device latencies.
  for (let k = 0; k < 24; k++) bars?.append(Object.assign(document.createElement("i"), { style: `--h:${30 + Math.random() * 45}%` }));
  const step = () => {
    tick++;
    if (bars) {
      const ms = 0.7 + Math.random() * 1.5;
      bars.firstElementChild?.remove();
      bars.append(Object.assign(document.createElement("i"), { style: `--h:${(ms / 2.4) * 100}%` }));
      if (last) last.textContent = `${ms.toFixed(1)} ms`;
    }
    if (ver && tick % 3 === 0) {
      ver.textContent = `v${++v}`;
      ver.parentElement.classList.remove("flash");
      void ver.offsetWidth;
      ver.parentElement.classList.add("flash");
    }
    if (sw && tick % 4 === 0) {
      const off = sw.classList.toggle("off");
      swLabel.textContent = off ? "Offline · still searching" : "Online · synced";
    }
  };
  onVisible(grid, (vis) => {
    clearInterval(timer);
    if (vis) timer = setInterval(step, 900);
  }, 0.05);
}
