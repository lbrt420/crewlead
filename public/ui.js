// Shared building blocks for the dashboard modules. Strings only ever become
// text nodes: run data quotes code and issue text and is never parsed as HTML.

export const ICONS = {
  orchestration: {
    paths: ["M6 8.5v1.5a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V8.5", "M12 13v2.5"],
    circles: [[6, 6, 2.5], [18, 6, 2.5], [12, 18, 2.5]],
  },
  agents: {
    paths: [
      "M7 9h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z",
      "M12 9V6",
      "M9.5 13v1.5",
      "M14.5 13v1.5",
    ],
    circles: [[12, 4.75, 1.25]],
  },
  runs: {
    paths: [
      "M5 7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z",
      "M10.5 9.2v5.6l4.5-2.8z",
    ],
  },
  planner: {
    paths: ["M9 6.5h10", "M9 12h10", "M9 17.5h10"],
    circles: [[5, 6.5, 1.2], [5, 12, 1.2], [5, 17.5, 1.2]],
  },
  implementer: { paths: ["M9 8l-4 4 4 4", "M15 8l4 4-4 4", "M13 6l-2 12"] },
  reviewer: {
    paths: ["M20 20l-4.2-4.2", "M8.4 11.2l1.8 1.8 3.2-3.6"],
    circles: [[11, 11, 7]],
  },
  walker: {
    paths: ["M8.5 3h7a1.5 1.5 0 0 1 1.5 1.5v15a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5v-15A1.5 1.5 0 0 1 8.5 3z", "M11 18h2"],
  },
  setup: { paths: ["M4 8l8-4 8 4v8l-8 4-8-4z", "M4 8l8 4 8-4", "M12 12v8"] },
  pr: {
    paths: ["M6 8.5v7", "M18 15.5V10a3 3 0 0 0-3-3h-3", "M14 4.5L11.5 7 14 9.5"],
    circles: [[6, 6, 2.5], [6, 18, 2.5], [18, 18, 2.5]],
  },
  report: { paths: ["M7 4h7l4 4v12H7z", "M14 4v4h4", "M10 12.5h5", "M10 16h5"] },
  check: { paths: ["M5 12.5l4.5 4.5L19 7.5"] },
  cross: { paths: ["M7 7l10 10", "M17 7L7 17"] },
  minus: { paths: ["M7 12h10"] },
  clock: { paths: ["M12 7.5V12l3 2"], circles: [[12, 12, 8]] },
  alert: { paths: ["M12 4l9 15.5H3z", "M12 10v4", "M12 16.6v.1"] },
  external: { paths: ["M14 5h5v5", "M19 5l-8 8", "M11 7H6v11h11v-5"] },
  commit: { paths: ["M3 12h6", "M15 12h6"], circles: [[12, 12, 3]] },
  branch: {
    paths: ["M7 8.5v7", "M17 8.5c0 4-10 2.5-10 7"],
    circles: [[7, 6, 2.5], [7, 18, 2.5], [17, 6, 2.5]],
  },
  plus: { paths: ["M12 5v14", "M5 12h14"] },
  search: { paths: ["M20 20l-4.6-4.6"], circles: [[10.5, 10.5, 6.5]] },
  back: { paths: ["M11 6l-6 6 6 6", "M5 12h14"] },
  key: { paths: ["M11.2 12.8L20 4", "M16.5 7.5l2.5 2.5", "M14 10l2 2"], circles: [[8, 16, 4]] },
  stop: { paths: ["M8 7h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z"] },
  user: { paths: ["M5 20c1.2-3.6 4-5.5 7-5.5s5.8 1.9 7 5.5"], circles: [[12, 8, 3.5]] },
  send: { paths: ["M4.5 12L20 4.5 15.5 20l-3-6.5z", "M12.5 13.5L20 4.5"] },
  chevron: { paths: ["M9 6l6 6-6 6"] },
  up: { paths: ["M12 19V5", "M6 11l6-6 6 6"] },
  pencil: { paths: ["M4 20l1-4.5L16.5 4 20 7.5 8.5 19z", "M14 6.5l3.5 3.5"] },
  down: { paths: ["M12 5v14", "M6 13l6 6 6-6"] },
  terminal: { paths: ["M4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11A1.5 1.5 0 0 1 4.5 5z", "M7.5 9.5l3 2.5-3 2.5", "M12.5 15h4"] },
  settings: {
    paths: ["M4 7h9", "M17 7h3", "M4 17h3", "M11 17h9"],
    circles: [[15, 7, 2.2], [9, 17, 2.2]],
  },
  shield: { paths: ["M12 3.5l7 2.6v5.4c0 4.3-2.8 7.4-7 9-4.2-1.6-7-4.7-7-9V6.1z", "M9 12l2.2 2.2 3.8-4"] },
  ask: {
    paths: ["M5.5 5h13A1.5 1.5 0 0 1 20 6.5v8a1.5 1.5 0 0 1-1.5 1.5H11l-4.5 3.5V16h-1A1.5 1.5 0 0 1 4 14.5v-8A1.5 1.5 0 0 1 5.5 5z", "M8.5 9.5h7", "M8.5 12.5h4"],
  },
};
ICONS.reporter = ICONS.report;
ICONS.plan = ICONS.planner;
ICONS.walkthrough = ICONS.walker;
ICONS.implement = ICONS.implementer;
ICONS.review = ICONS.reviewer;
ICONS.custom = ICONS.pencil;

const SVG_NS = "http://www.w3.org/2000/svg";

export function icon(name) {
  // The second reviewer is "reviewer-2" and looks like the first.
  const spec = ICONS[name] ?? ICONS[name?.replace(/-\d+$/, "")] ?? ICONS.runs;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("icon");
  for (const d of spec.paths ?? []) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  for (const [cx, cy, r] of spec.circles ?? []) {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", cx);
    circle.setAttribute("cy", cy);
    circle.setAttribute("r", r);
    svg.append(circle);
  }
  return svg;
}

// Tiny element builder. Strings become text nodes, never markup.
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
  return el;
}

// The agent roles of a run, as people call them.
// ---------- formatting ----------

export function parseTime(iso) {
  if (typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function formatRelative(ms, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function formatClock(iso) {
  const ms = parseTime(iso);
  if (ms === null) return null;
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// 98000 → "98k", 9400 → "9.4k": token counts only need two digits of truth.
export function formatTokens(n) {
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function tokensLine(tokens) {
  if (!tokens) return null;
  const input = formatTokens(tokens.input);
  const output = formatTokens(tokens.output);
  if (!input && !output) return null;
  return `${input ?? 0} in, ${output ?? 0} out`;
}

export function tokensTitle(tokens) {
  if (!tokens) return null;
  const parts = [`${(tokens.input ?? 0).toLocaleString()} input`, `${(tokens.output ?? 0).toLocaleString()} output`];
  if (tokens.cacheRead) parts.push(`${tokens.cacheRead.toLocaleString()} read from cache`);
  return `Tokens: ${parts.join(", ")}`;
}

// Time labels carry their source so one ticker can refresh them in place,
// without rebuilding rows (which would drop focus and scroll).
export function timeLabel(kind, iso, className) {
  const ms = parseTime(iso);
  if (ms === null) return null;
  const el = h("time", { class: className, datetime: iso, dataset: { tick: kind } });
  el.dataset.at = String(ms);
  paintTime(el, Date.now());
  return el;
}

export function paintTime(el, now) {
  const at = Number(el.dataset.at);
  const label = el.dataset.tick === "elapsed" ? formatDuration(now - at) : formatRelative(at, now);
  if (el.textContent !== label) el.textContent = label;
}

// One wording for a run whose walkthrough waits in line for the agent phone,
// so the steps, the lists, the chat strip and the Live tab never disagree.
export function phoneWaitText(run) {
  const wait = run?.phoneWait;
  if (!wait) return null;
  return wait.holder ? `Waiting for the phone (in use by ${wait.holder})` : "Waiting for the phone";
}

export function titleCase(word) {
  return word ? word.charAt(0).toUpperCase() + word.slice(1) : "";
}

export function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

// ---------- data ----------

export const text = (value) => (typeof value === "string" && value.trim() ? value : null);

export const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

// Only http(s) links are rendered, so a run file cannot inject a
// javascript: url. A same origin path ("/reports/ABC-1/") is what the
// pipeline writes for its report page, so it resolves against this page.
export function safeUrl(value) {
  if (!text(value)) return null;
  try {
    const relative = value.startsWith("/") && !value.startsWith("//");
    const url = relative ? new URL(value, location.origin) : new URL(value);
    // "/\\host" or a tab in the path parses to another host: a path must stay here.
    if (relative && url.origin !== location.origin) return null;
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

// ---------- rendering ----------

// Rebuild a container only when its inputs changed, and carry focus and
// scroll across the rebuild so polling never moves the user.
const signatures = new WeakMap();

export function renderInto(container, signature, build) {
  if (signatures.get(container) === signature) return false;
  signatures.set(container, signature);
  const active = document.activeElement;
  const focusKey = container.contains(active) ? active.dataset.focusKey : null;
  const scrollTop = container.scrollTop;
  container.replaceChildren(...[build()].flat(Infinity).filter(Boolean));
  container.scrollTop = scrollTop;
  if (focusKey) {
    for (const el of container.querySelectorAll("[data-focus-key]")) {
      if (el.dataset.focusKey === focusKey) {
        el.focus({ preventScroll: true });
        break;
      }
    }
  }
  return true;
}

export const emptyNote = (words) => h("p", { class: "chat-empty" }, words);

export function statusDot(status) {
  return h("span", { class: "dot", dataset: { status }, "aria-hidden": "true" });
}

export function statusPill(status, label) {
  return h("span", { class: "pill", dataset: { status } }, statusDot(status), label);
}

export function modelBadge(model) {
  return model ? h("span", { class: "badge", title: `Model: ${model}` }, model) : null;
}

// "Raise the limit in Settings": the word becomes a way there. onFollow runs
// first, so a dialog can close before the view changes.
export function settingsLinkParts(message, onFollow) {
  const at = message.indexOf("Settings");
  if (at === -1) return [message];
  const link = h("a", { class: "error-link", href: "#settings", onclick: () => onFollow?.() }, "Settings");
  return [message.slice(0, at), link, message.slice(at + "Settings".length)];
}

export function idChip(id) {
  return h("span", { class: "id-chip" }, id);
}

// An empty tab: what is missing and why.
export function tabNote({ iconName, title, body, action, tone }) {
  return h(
    "div",
    { class: "tab-note", dataset: { tone: tone ?? "neutral" } },
    iconName ? h("span", { class: "tab-note-icon" }, icon(iconName)) : null,
    h("p", { class: "tab-note-title" }, title),
    body ? h("p", { class: "tab-note-body" }, body) : null,
    action ?? null,
  );
}
