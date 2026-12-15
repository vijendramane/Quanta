// Every page: theme, menus, copy buttons, code tabs, docs menu, scroll reveals, card spotlight.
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
    document.body.classList.toggle("menu-open", open);
  });

  // Dropdown menus (Product, Resources): open on hover with a mouse, on click or keyboard
  // anywhere; Escape or a click elsewhere closes them.
  const items = [...document.querySelectorAll(".nav-item.has-menu")];
  const closeAll = (except) =>
    items.forEach((it) => {
      if (it === except) return;
      it.classList.remove("open");
      it.querySelector("button").setAttribute("aria-expanded", "false");
    });
  for (const it of items) {
    const btn = it.querySelector("button");
    btn.addEventListener("click", () => {
      // A mouse click right after hovering opened the menu should keep it open, not toggle it shut.
      const open = Date.now() - (it.hoverAt ?? 0) < 600 || !it.classList.contains("open");
      closeAll(it);
      it.classList.toggle("open", open);
      btn.setAttribute("aria-expanded", String(open));
    });
    it.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse" && matchMedia("(min-width: 961px)").matches) { closeAll(it); it.hoverAt = Date.now(); it.classList.add("open"); btn.setAttribute("aria-expanded", "true"); } });
    it.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && matchMedia("(min-width: 961px)").matches) closeAll(); });
  }
  document.addEventListener("click", (e) => { if (!e.target.closest?.(".nav-item")) closeAll(); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const open = items.find((it) => it.classList.contains("open"));
    closeAll();
    open?.querySelector("button").focus();
  });
  // Following a link inside the phone menu closes it (same-page anchors don't reload).
  nav?.addEventListener("click", (e) => {
    if (e.target.closest("a") && nav.classList.contains("open")) {
      nav.classList.remove("open");
      menu?.setAttribute("aria-expanded", "false");
      document.body.classList.remove("menu-open");
    }
  });

  // The header turns solid once the page scrolls.
  const header = document.querySelector(".site-header");
  const onScroll = () => header?.classList.toggle("scrolled", scrollY > 8);
  addEventListener("scroll", onScroll, { passive: true });
  onScroll();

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
