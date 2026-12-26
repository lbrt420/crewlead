// On phones the top bar and the view tabs slide away while scrolling down and
// come back on the first scroll up, so the run gets the whole screen.

const NARROW = window.matchMedia("(max-width: 960px)");
// Small jitters (a finger resting, iOS rubber banding) must not flicker it.
const MIN_DELTA = 8;
// Near the top the header always shows: there is nothing to make room for.
const ALWAYS_SHOWN_ABOVE = 80;

export function setupAutoHideHeader() {
  const root = document.documentElement;
  const sidebar = document.querySelector(".sidebar");
  let lastY = window.scrollY;
  let ticking = false;

  const setHidden = (hidden) => {
    if (root.classList.contains("chrome-hidden") !== hidden) root.classList.toggle("chrome-hidden", hidden);
  };

  // The tab strip's height decides how far it must travel to leave the screen.
  const measure = () => {
    if (sidebar) root.style.setProperty("--tabs-h", `${sidebar.offsetHeight}px`);
  };

  function update() {
    ticking = false;
    const y = window.scrollY;
    // iOS reports positions past the end while it bounces; the spring back
    // would read as an upward scroll and pop the header back in.
    const max = document.documentElement.scrollHeight - window.innerHeight;
    if (y > max) {
      lastY = Math.min(lastY, max);
      return;
    }
    const delta = y - lastY;
    if (!NARROW.matches || y < ALWAYS_SHOWN_ABOVE || document.querySelector("dialog[open]")) {
      setHidden(false);
      lastY = y;
      return;
    }
    // Keyboard or screen reader focus in the header keeps it on screen. Focus
    // left there by a tap or by a closing dialog must not pin it forever.
    if (document.querySelector(".topbar :focus-visible, .sidebar :focus-visible")) {
      setHidden(false);
    } else if (delta > MIN_DELTA) {
      setHidden(true);
    } else if (delta < -MIN_DELTA) {
      setHidden(false);
    } else return;
    lastY = y;
  }

  window.addEventListener(
    "scroll",
    () => {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(update);
      }
    },
    { passive: true },
  );
  document.addEventListener("focusin", (e) => {
    if (e.target.matches?.(":focus-visible") && e.target.closest?.(".topbar, .sidebar")) setHidden(false);
  });
  window.addEventListener("resize", measure);
  NARROW.addEventListener("change", () => {
    measure();
    if (!NARROW.matches) setHidden(false);
  });
  measure();
}
