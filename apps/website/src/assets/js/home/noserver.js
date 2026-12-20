// "No server. Really.": the real <quanta-search> widget on a static bundle hosted with the site.
// Loaded only when the section approaches; types one example query the first time it is seen.
import { $, onVisible, reduced, sleep } from "../lib.js";

const el = $("home-search");
const theme = () => el?.setAttribute("theme", document.documentElement.dataset.theme === "light" ? "light" : "dark");
let started = false;

onVisible(el?.closest("section"), async (seen) => {
  if (!seen || started || !el) return;
  started = true;
  theme();
  new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  el.addEventListener("quanta-select", (e) => e.preventDefault());
  el.addEventListener(
    "quanta-ready",
    async () => {
      if (el.value) return;
      const q = "waterproof jacket for rain";
      if (reduced) return void (el.value = q);
      await sleep(500);
      for (let i = 1; i <= q.length && !el.matches(":focus-within"); i++) {
        el.value = q.slice(0, i);
        await sleep(45);
      }
    },
    { once: true },
  );
  await import("../../sdk/dist/element.js");
}, 0.05);
