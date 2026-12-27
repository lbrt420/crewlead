// The owner's hands on a phone that a finished run keeps on: the screen as a
// picture that takes taps and swipes, and a few keys under it. Everything
// goes through the dashboard server; this page never talks to the phone.

import { formatClock, h, icon } from "/ui.js";

// The size every phone command counts in (see lib/bridge-commands.mts).
const SCREEN = { width: 1080, height: 2400 };
const FRAME_EVERY_MS = 1000;
// A finger that moved less than this tapped.
const TAP_SLOP_PX = 10;
// Keys typed on the picture are sent together, not one request per letter.
const TYPE_PAUSE_MS = 250;
const TYPABLE = /^[A-Za-z0-9_@.\-+:,/ ]$/;

/**
 * @param {{ id: string, phoneHold: { until: string } }} run
 * @returns {{ el: HTMLElement, start: () => void, stop: () => void }}
 */
export function phoneHands(run) {
  const base = `/api/runs/${encodeURIComponent(run.id)}/phone`;
  const img = h("img", { class: "live-screen", alt: `The phone of ${run.id}`, draggable: "false", hidden: true });
  const status = h("p", { class: "live-stamp", role: "status" }, "Getting the phone's screen");
  let timer = null;
  let loading = false;
  let ended = false;
  let down = null;
  let typed = "";
  let typeTimer = null;

  const say = (text) => (status.textContent = text);

  async function frame() {
    if (loading || ended) return;
    loading = true;
    try {
      const res = await fetch(`${base}/screen`, { cache: "no-store" });
      if (res.status === 409) return over();
      if (!res.ok) return say("The phone did not answer. Trying again.");
      const url = URL.createObjectURL(await res.blob());
      const next = new Image();
      next.onload = () => {
        const old = img.src;
        img.src = url;
        img.hidden = false;
        if (old.startsWith("blob:")) URL.revokeObjectURL(old);
      };
      next.onerror = () => URL.revokeObjectURL(url);
      next.src = url;
      if (status.dataset.tone !== "error") say(idle);
    } catch {
      say("No answer from the dashboard server");
    } finally {
      loading = false;
    }
  }

  function over() {
    ended = true;
    stop();
    screen.classList.add("is-off");
    say("The phone is off. Run the walkthrough again to get it back.");
    for (const b of el.querySelectorAll("button, input")) b.disabled = true;
  }

  const idle = `Tap, swipe and type on the picture. Yours until ${formatClock(run.phoneHold.until)}, or until the PR is merged.`;

  async function send(what, body) {
    if (ended) return;
    delete status.dataset.tone;
    try {
      const res = await fetch(`${base}/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
      if (res.status === 409 && what !== "stop") {
        const data = await res.json().catch(() => ({}));
        if (data.error === "no_phone") return over();
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        status.dataset.tone = "error";
        say(data.message ?? "The phone refused that.");
        return;
      }
      if (what === "stop") return over();
      // The app needs a moment to draw what the touch did.
      setTimeout(frame, 350);
    } catch {
      status.dataset.tone = "error";
      say("No answer from the dashboard server");
    }
  }

  // A point of the picture, in the phone's own numbers.
  function at(event) {
    const box = img.getBoundingClientRect();
    const x = ((event.clientX - box.left) / box.width) * SCREEN.width;
    const y = ((event.clientY - box.top) / box.height) * SCREEN.height;
    return { x: Math.round(Math.min(SCREEN.width, Math.max(0, x))), y: Math.round(Math.min(SCREEN.height, Math.max(0, y))) };
  }

  function flushTyped() {
    clearTimeout(typeTimer);
    typeTimer = null;
    const text = typed;
    typed = "";
    if (text) void send("text", { text });
  }

  const screen = h(
    "div",
    {
      class: "live-phone live-hands",
      tabindex: "0",
      role: "application",
      "aria-label": `The phone of ${run.id}. Click to tap, drag to swipe, type to enter text.`,
      onpointerdown: (e) => {
        if (ended || img.hidden) return;
        screen.setPointerCapture(e.pointerId);
        down = { ...at(e), px: e.clientX, py: e.clientY, t: performance.now() };
      },
      onpointerup: (e) => {
        if (!down) return;
        const from = down;
        down = null;
        const to = at(e);
        if (Math.hypot(e.clientX - from.px, e.clientY - from.py) < TAP_SLOP_PX) return void send("tap", { x: from.x, y: from.y });
        const ms = Math.round(Math.min(2000, Math.max(120, performance.now() - from.t)));
        void send("swipe", { x1: from.x, y1: from.y, x2: to.x, y2: to.y, ms });
      },
      onpointercancel: () => (down = null),
      onkeydown: (e) => {
        if (ended || e.ctrlKey || e.metaKey || e.altKey) return;
        const key = { Enter: "enter", Backspace: "delete", Escape: "back" }[e.key];
        if (key) {
          e.preventDefault();
          flushTyped();
          return void send("key", { key });
        }
        if (!TYPABLE.test(e.key)) return;
        e.preventDefault();
        typed += e.key;
        clearTimeout(typeTimer);
        typeTimer = setTimeout(flushTyped, TYPE_PAUSE_MS);
      },
    },
    img,
  );

  const field = h("input", {
    class: "search-input hands-text",
    type: "text",
    maxlength: "500",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    placeholder: "Text to type on the phone",
    "aria-label": "Text to type on the phone",
  });
  const key = (name, label) => h("button", { class: "btn btn-ghost", type: "button", onclick: () => send("key", { key: name }) }, label);

  const el = h(
    "div",
    { class: "live-wrap" },
    screen,
    status,
    h(
      "form",
      {
        class: "hands-row",
        onsubmit: (e) => {
          e.preventDefault();
          const text = field.value;
          if (!text.trim()) return;
          field.value = "";
          void send("text", { text });
        },
      },
      field,
      h("button", { class: "btn btn-primary", type: "submit" }, "Type"),
    ),
    h("div", { class: "hands-row" }, key("back", "Back"), key("home", "Home"), key("enter", "Enter"), key("delete", "Delete"), h("button", { class: "btn btn-ghost", type: "button", onclick: () => send("restart") }, "Restart app")),
    h(
      "div",
      { class: "hands-row" },
      h("button", { class: "btn btn-warn", type: "button", onclick: () => send("stop") }, icon("report"), "Turn the phone off"),
    ),
    h("p", { class: "field-hint hands-note" }, "The phone is the one the agent used, as it left it. It gives way when another run waits and you have not touched it for a while. The app has no internet here."),
  );

  function start() {
    if (timer || ended) return;
    void frame();
    timer = setInterval(frame, FRAME_EVERY_MS);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { el, start, stop };
}
