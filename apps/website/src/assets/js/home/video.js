// The intro film plays silently when in view; the play button restarts it with controls.
import { $, reduced, onVisible } from "../lib.js";

(() => {
  const video = $("intro-video"), btn = $("video-play");
  if (!video || !btn) return;
  let userStarted = false;
  const showButton = (show) => (btn.hidden = !show);
  btn.addEventListener("click", () => {
    userStarted = true;
    video.controls = true;
    video.currentTime = 0;
    video.play().catch(() => {});
  });
  video.addEventListener("play", () => showButton(false));
  video.addEventListener("pause", () => { if (!userStarted) showButton(true); });
  // Play silently when scrolled into view, like a moving picture; pause when out of view.
  onVisible(video, (v) => {
    if (reduced) return;
    if (v && video.paused) video.play().catch(() => {});
    else if (!v && !video.paused && !userStarted) video.pause();
  }, 0.5);
})();
