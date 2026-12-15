// Help center: filter the answers as you type. Matches words in questions, answers and tags.
const input = document.getElementById("help-q");
const groups = [...document.querySelectorAll("[data-group]")];
const count = document.getElementById("help-count");
const empty = document.getElementById("help-empty");
const cats = document.getElementById("topics");

const norm = (s) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
const index = groups.flatMap((g) => [...g.querySelectorAll("details")].map((d) => ({ d, g, text: norm(`${d.textContent} ${d.dataset.tags ?? ""}`) })));
const total = index.length;

function apply() {
  const words = norm(input.value).split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const it of index) {
    const hit = words.every((w) => it.text.includes(w));
    it.d.hidden = !hit;
    if (hit) shown++;
    // Open matching answers while searching, so the answer is visible straight away.
    if (words.length) it.d.open = hit && shown <= 3;
  }
  for (const g of groups) g.hidden = ![...g.querySelectorAll("details")].some((d) => !d.hidden);
  empty.hidden = shown > 0;
  cats.hidden = words.length > 0;
  count.textContent = words.length ? `${shown} of ${total} answers match` : `${total} answers in ${groups.length} topics`;
  const url = new URL(location.href);
  if (words.length) url.searchParams.set("q", input.value); else url.searchParams.delete("q");
  history.replaceState(null, "", url);
}

if (input) {
  input.value = new URLSearchParams(location.search).get("q") ?? "";
  input.addEventListener("input", apply);
  document.getElementById("help-form")?.addEventListener("submit", (e) => { e.preventDefault(); apply(); });
  apply();
  // Opening a topic card jumps to its group and opens the first answer.
  const openGroup = () => {
    const g = location.hash ? groups.find((x) => `#${x.id}` === location.hash) : null;
    g?.querySelector("details")?.setAttribute("open", "");
  };
  addEventListener("hashchange", openGroup);
  openGroup();
}
