// Contact form. The site is static, so a message is handed to the visitor's email app when a
// contact address is configured (site.config.json "contactEmail"), or otherwise opened as a
// pre-filled GitHub issue. Nothing is sent without the visitor seeing it first.
const form = document.getElementById("contact-form");
if (form) {
  const email = form.dataset.email.trim();
  const github = form.dataset.github.replace(/\/+$/, "");
  const msg = document.getElementById("contact-msg");
  const how = document.getElementById("contact-how");
  const topic = document.getElementById("topic");
  const emailField = form.elements.email.closest(".field");

  const LABELS = { sales: "Sales & business", support: "Support", partnership: "Partnerships", "early-access": "Early access to the hosted cloud", other: "Something else" };

  if (email) {
    how.textContent = `Opens your email app with the message ready to send to ${email}.`;
  } else {
    // GitHub issues are public: don't ask for an email address that would be published.
    emailField.hidden = true;
    form.elements.email.required = false;
    how.innerHTML = "Opens GitHub with your message ready to post, and we reply there. GitHub messages are public, so leave out anything private. For a security issue, use the <a href=\"security.html\">security page</a>.";
  }

  // ?topic=sales (from pricing and other pages) and the topic buttons preselect the topic.
  const pick = (t) => {
    if (!(t in LABELS)) return;
    topic.value = t;
    document.querySelectorAll(".way[data-topic]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.topic === t)));
  };
  pick(new URLSearchParams(location.search).get("topic") ?? "sales");
  topic.addEventListener("change", () => pick(topic.value));
  document.querySelectorAll(".way[data-topic]").forEach((b) =>
    b.addEventListener("click", () => {
      pick(b.dataset.topic);
      form.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
      form.elements.name.focus({ preventScroll: true });
    }),
  );

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = form.elements;
    const err = (text, el) => {
      msg.textContent = text;
      msg.className = "form-msg err";
      el?.focus();
    };
    if (!f.name.value.trim()) return err("Please enter your name.", f.name);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.value.trim())) return err("Please enter a valid email address so we can reply.", f.email);
    if (f.message.value.trim().length < 10) return err("Please write a short message (at least a sentence).", f.message);

    const label = LABELS[topic.value];
    const company = f.company.value.trim();
    const subject = `[${label}] ${company || f.name.value.trim()}`;
    const lines = [`Name: ${f.name.value.trim()}`];
    if (company) lines.push(`Company or app: ${company}`);
    if (email) lines.push(`Email: ${f.email.value.trim()}`);
    lines.push(`Topic: ${label}`, "", f.message.value.trim());
    const body = lines.join("\n");
    const url = email
      ? `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
      : `${github}/issues/new?title=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    msg.className = "form-msg ok";
    msg.textContent = email ? "Opening your email app…" : "Opening GitHub with your message…";
    if (email) location.href = url;
    else {
      const tab = window.open(url, "_blank");
      if (tab) tab.opener = null;
      else location.href = url; // pop-up blocked: open it here instead
    }
  });
}
