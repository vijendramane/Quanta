// The hero's search bar: types what people say, shows the words Quanta matched and what it found.
import { $, reduced, onVisible, sleep } from "../lib.js";

const text = $("hq-text"), meaning = $("hq-meaning"), result = $("hq-result"), box = $("hero-query");
const SCENES = [
  { q: "boots for wet hikes", m: ["boots", "wet", "hiking"], r: "Trailblazer Hiking Boots", ms: "1.3" },
  { q: "how do i reset my pasword", m: ["reset", "password", "typo forgiven"], r: "Reset your password · help article", ms: "0.9" },
  { q: "waterproof jacket for rain", m: ["waterproof", "jacket", "rain"], r: "Packable Rain Jacket", ms: "1.1" },
  { q: "repair a leaking faucet", m: ["faucet", "leak", "repair"], r: "Faucet leaks: repair manual · page 14", ms: "1.6" },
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
