// The hero's search bar: types what people say, shows what Quanta understood and what it found.
import { $, reduced, onVisible, sleep } from "../lib.js";

const text = $("hq-text"), meaning = $("hq-meaning"), result = $("hq-result"), box = $("hero-query");
const SCENES = [
  { q: "boots for wet hikes", m: ["waterproof", "hiking", "footwear"], r: "Trailblazer Hiking Boots", ms: "1.3" },
  { q: "how do I send it back", m: ["returns", "refund", "order"], r: "Returns & refunds · help article", ms: "0.9" },
  { q: "something warm for camping", m: ["insulated", "outdoor", "sleeping"], r: "Down Sleeping Bag, −5 °C", ms: "1.1" },
  { q: "fix a dripping tap", m: ["faucet", "leak", "repair"], r: "Faucet repair manual · page 14", ms: "1.6" },
];

if (text && !reduced) {
  let alive = false, busy = false, i = 0;
  const show = (s) => {
    meaning.replaceChildren(...s.m.map((m, k) => {
      const c = Object.assign(document.createElement("span"), { textContent: m });
      c.style.setProperty("--d", `${k * 0.08}s`);
      return c;
    }));
    result.querySelector("b").textContent = s.r;
    result.querySelector("small").textContent = `${s.ms} ms · on this device · offline`;
    box.classList.add("done");
  };
  const play = async () => {
    if (busy) return;
    busy = true;
    while (alive) {
      await sleep(2800);
      if (!alive) break;
      const s = SCENES[(i = (i + 1) % SCENES.length)];
      box.classList.remove("done");
      while (text.textContent.length) { text.textContent = text.textContent.slice(0, -1); await sleep(18); }
      await sleep(250);
      for (const ch of s.q) { text.textContent += ch; await sleep(45 + Math.random() * 55); }
      await sleep(180);
      show(s);
    }
    busy = false;
  };
  onVisible(box, (v) => { alive = v; if (v) play(); });
}
