// Small progressive enhancements: theme, mobile menu, copy buttons, code tabs, docs menu.
(() => {
  const root = document.documentElement;
  document.querySelector(".theme-toggle")?.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    localStorage.setItem("quanta.site.theme", next);
  });

  const menu = document.querySelector(".menu-toggle");
  const nav = document.getElementById("main-nav");
  menu?.addEventListener("click", () => {
    const open = nav.classList.toggle("open");
    menu.setAttribute("aria-expanded", String(open));
  });

  const docsNav = document.querySelector(".docs-nav");
  docsNav?.querySelector(".docs-nav-toggle")?.addEventListener("click", (e) => {
    const open = docsNav.classList.toggle("open");
    e.currentTarget.setAttribute("aria-expanded", String(open));
  });

  for (const btn of document.querySelectorAll(".codeblock .copy")) {
    btn.addEventListener("click", async () => {
      const text = btn.parentElement.querySelector("pre").innerText;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
      } catch {
        btn.textContent = "Select & copy";
      }
      setTimeout(() => (btn.textContent = "Copy"), 1500);
    });
  }

  // <div data-tabs> with buttons [data-tab=i] and panels [data-panel=i]
  for (const group of document.querySelectorAll("[data-tabs]")) {
    const buttons = group.querySelectorAll("[data-tab]");
    const panels = group.querySelectorAll("[data-panel]");
    const show = (id) => {
      buttons.forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === id)));
      panels.forEach((p) => (p.hidden = p.dataset.panel !== id));
    };
    buttons.forEach((b) => b.addEventListener("click", () => show(b.dataset.tab)));
    if (buttons[0]) show(buttons[0].dataset.tab);
  }

  // Scroll-in reveals. Anything already on screen shows at once; the rest as it scrolls in.
  const reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add("in");
            io.unobserve(e.target);
          }
        }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    reveals.forEach((el) => io.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add("in"));
  }

  // Spotlight that follows the pointer on cards.
  document.addEventListener("pointermove", (e) => {
    const card = e.target.closest?.(".spot");
    if (!card) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty("--mx", `${e.clientX - r.left}px`);
    card.style.setProperty("--my", `${e.clientY - r.top}px`);
  });
})();
