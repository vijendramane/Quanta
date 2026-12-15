// Helpers shared by the page scripts.
export const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
export const $ = (id) => document.getElementById(id);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Calls cb(true/false) as the element enters or leaves the viewport. */
export function onVisible(el, cb, threshold = 0.15) {
  if (!el) return;
  if (!("IntersectionObserver" in window)) return cb(true);
  new IntersectionObserver((es) => es.forEach((e) => cb(e.isIntersecting)), { threshold }).observe(el);
}
