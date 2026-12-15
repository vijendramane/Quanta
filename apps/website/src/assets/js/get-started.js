// Get started page: show the hosted-cloud option that applies, and "Sign in to your server".
const consoleUrl = document.querySelector('meta[name="quanta-console"]')?.content ?? "";
for (const el of document.querySelectorAll("[data-cloud]")) el.hidden = (el.dataset.cloud === "live") !== Boolean(consoleUrl);

const KEY = "quanta.site.server";
const form = document.getElementById("signin-form");
const input = document.getElementById("server");
const msg = document.getElementById("signin-msg");
input.value = localStorage.getItem(KEY) ?? (consoleUrl ? new URL(consoleUrl).host : "");

/** "quanta.acme.com", "https://quanta.acme.com/login", "localhost:8080" -> origin, or an error. */
export function toOrigin(raw) {
  let s = raw.trim();
  if (!s) return { error: "Enter your server's address." };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = (/^(localhost|127\.0\.0\.1)(:|$)/.test(s) ? "http://" : "https://") + s;
  let url;
  try {
    url = new URL(s);
  } catch {
    return { error: "That doesn't look like a web address." };
  }
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return { error: "Use an https:// address." };
  if (!local && !url.hostname.includes(".")) return { error: "Enter the full address, like quanta.yourcompany.com." };
  return { origin: url.origin };
}

async function reachable(origin) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    // An opaque response is enough: it proves something answers at that address.
    await fetch(`${origin}/healthz`, { mode: "no-cors", signal: ctl.signal, cache: "no-store" });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  msg.className = "form-msg";
  const { origin, error } = toOrigin(input.value);
  if (error) {
    msg.className = "form-msg err";
    msg.textContent = error;
    input.focus();
    return;
  }
  msg.textContent = `Checking ${new URL(origin).host}…`;
  const ok = await reachable(origin);
  if (!ok) {
    msg.className = "form-msg err";
    msg.innerHTML = "";
    msg.append(`Couldn't reach ${new URL(origin).host}. Check the address, or `);
    const a = Object.assign(document.createElement("a"), { href: `${origin}/login`, textContent: "continue anyway" });
    a.addEventListener("click", () => localStorage.setItem(KEY, new URL(origin).host));
    msg.append(a, ".");
    return;
  }
  localStorage.setItem(KEY, origin.replace(/^https:\/\//, ""));
  location.assign(`${origin}/login`);
});
