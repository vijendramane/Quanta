// The phone in the showcase types a query and shows results found on the device.
import { $, reduced, onVisible } from "../lib.js";

(() => {
  const q = $("ph-q"), box = $("ph-results"), meta = $("ph-meta"), mode = $("ph-mode"), chip = $("chip-ms");
  if (!q || reduced) return;
  const C = { a: "#6d63ff", b: "#22b8a0", c: "#f0a540", d: "#e2557a", e: "#3b82f6", f: "#8b5cf6" };
  const scenes = [
    { q: "boots for wet hikes", offline: true, items: [["Trailblazer Hiking Boots", "Waterproof · ankle support", "$129", C.a], ["Rain Boots", "Waterproof rubber", "$49", C.b], ["Merino Hiking Socks", "Stay dry, no odor", "$19", C.c], ["Packable Rain Jacket", "Waterproof shell", "$99", C.d]] },
    { q: "insulated and warm for camp", offline: true, items: [["Down Sleeping Bag", "Comfort to −5 °C", "$189", C.e], ["Insulated Parka", "Hooded, windproof", "$240", C.f], ["Merino Base Layer", "Warm, breathable", "$79", C.c], ["Fleece Camp Blanket", "Packs small", "$39", C.b]] },
    { q: "cycling lights and gloves", offline: false, items: [["Cycling Light Set", "USB rechargeable", "$35", C.a], ["Cycling Gloves", "Padded palms", "$29", C.d], ["Insulated Bottle", "Keeps cold 24 h", "$25", C.b], ["Saddle Bag", "Fits a spare tube", "$42", C.e]] },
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
