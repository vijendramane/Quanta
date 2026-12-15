// Cloud search vs on-device search, as two racing bars.
import { $, reduced, onVisible } from "../lib.js";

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
