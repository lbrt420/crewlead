// A changed file and its lines, for every place that shows them: the Changes
// tab and the files a held back push is about. One reader, one look.

import { h, icon, renderInto, text } from "/ui.js";

const TIMEOUT_MS = 20_000;
const LINES_MAX = 1500;

export function diffBar(added, removed) {
  const total = added + removed;
  const cells = 5;
  const green = total ? Math.round((added / total) * cells) : 0;
  const red = total ? cells - green : 0;
  return h(
    "span",
    { class: "diff-bar", "aria-hidden": "true" },
    Array.from({ length: cells }, (_, i) => h("i", { dataset: { kind: i < green ? "add" : i < green + red ? "del" : "none" } })),
  );
}

export function diffNumbers(added, removed) {
  return h(
    "span",
    { class: "diff-numbers" },
    h("span", { class: "diff-add" }, `+${added}`, h("span", { class: "sr-only" }, " lines added")),
    h("span", { class: "diff-del" }, `\u2212${removed}`, h("span", { class: "sr-only" }, " lines removed")),
  );
}

export function pathLabel(path) {
  const slash = path.lastIndexOf("/");
  return h("span", { class: "file-path", title: path }, slash >= 0 ? h("span", { class: "file-dir" }, path.slice(0, slash + 1)) : null, h("span", { class: "file-name" }, path.slice(slash + 1)));
}

// Unified diff to rows. Everything before the first @@ repeats the file name.
export function parsePatch(patch) {
  const rows = [];
  let old = 0;
  let now = 0;
  let inside = false;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
    if (head) {
      inside = true;
      old = Number(head[1]);
      now = Number(head[2]);
      rows.push({ kind: "gap", text: head[3] });
    } else if (inside && line[0] === "+") rows.push({ kind: "add", at: now++, text: line.slice(1) });
    else if (inside && line[0] === "-") rows.push({ kind: "del", at: old++, text: line.slice(1) });
    else if (inside && line[0] === " ") {
      rows.push({ kind: "same", at: now++, text: line.slice(1) });
      old++;
    }
  }
  return rows;
}

const MARK = { add: "+", del: "\u2212", same: " " };
const SAID = { add: "added ", del: "removed " };

// `before`: the lines this box showed last time, to light up what is new.
function patchRows(rows, before) {
  return rows.slice(0, LINES_MAX).map((r) =>
    r.kind === "gap"
      ? h("div", { class: "patch-gap" }, r.text || "\u00b7\u00b7\u00b7")
      : h(
          "div",
          { class: "patch-line", dataset: { kind: r.kind, fresh: before && r.kind !== "same" && !before.has(r.kind + r.text) ? "true" : null } },
          h("span", { class: "patch-at", "aria-hidden": "true" }, String(r.at)),
          h("span", { class: "patch-mark", "aria-hidden": "true" }, MARK[r.kind]),
          SAID[r.kind] ? h("span", { class: "sr-only" }, SAID[r.kind]) : null,
          h("code", null, r.text || " "),
        ),
  );
}

export async function getJson(url) {
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  if (!res) throw new Error("No answer from the dashboard server.");
  const body = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(text(body?.message) ?? `The server refused it (${res.status}).`), { code: body?.error });
  return body;
}

// The lines of one run's files, read once per version of a file. `onChange`
// runs when an answer came in, so the owner of the page can draw it.
export function patchStore(onChange) {
  let visit = 0;
  // path → { stamp, rows, cut, before, error, failed }
  const patches = new Map();
  const loading = new Set();

  // `stamp` names the version of the file: the same one is never read twice.
  async function load(runId, file, stamp) {
    const known = patches.get(file.path);
    if (known?.failed || known?.stamp === stamp || loading.has(file.path)) return;
    loading.add(file.path);
    const mine = visit;
    let next;
    try {
      const got = await getJson(`/api/runs/${encodeURIComponent(runId)}/changes/file?path=${encodeURIComponent(file.path)}`);
      next = { stamp, rows: parsePatch(got.patch), cut: got.cut, before: known?.rows ? new Set(known.rows.map((r) => r.kind + r.text)) : null, error: null };
    } catch (err) {
      next = { ...(known ?? { rows: null }), stamp: null, error: err.message, failed: true };
    }
    if (mine !== visit) return;
    loading.delete(file.path);
    patches.set(file.path, next);
    onChange();
  }

  // `onRetry`: where nothing polls, a failed read gets a button instead.
  function box(file, { onRetry } = {}) {
    const p = patches.get(file.path);
    if (file.binary) return h("p", { class: "patch-note" }, "Not a text file.");
    if (!p?.rows) {
      const retry = p?.failed && onRetry ? h("button", { class: "patch-retry", type: "button", dataset: { focusKey: `retry:${file.path}` }, onclick: onRetry }, "Try again") : null;
      return h("p", { class: "patch-note" }, p?.error ?? "Loading the lines", retry);
    }
    if (!p.rows.length) return h("p", { class: "patch-note" }, "No lines to show.");
    const cut = p.cut || p.rows.length > LINES_MAX;
    return [
      h("div", { class: "patch", tabindex: "0", role: "region", "aria-label": `Changes in ${file.path}`, dataset: { focusKey: `patch:${file.path}`, path: file.path } }, h("div", { class: "patch-rows" }, patchRows(p.rows, p.before))),
      cut ? h("p", { class: "patch-note" }, "Only the first part is shown. This file changed a lot.") : null,
    ];
  }

  return {
    load,
    box,
    get: (path) => patches.get(path),
    // What of a file's lines a redraw depends on.
    sign(path) {
      const p = patches.get(path);
      return [p?.stamp, p?.error];
    },
    // Lets every failed read try once more; says whether there was one.
    retryFailed() {
      const failed = [...patches.values()].filter((p) => p.failed);
      for (const p of failed) p.failed = false;
      return failed.length > 0;
    },
    // One file, asked for by hand: its old error goes, so the wait shows.
    retry(path) {
      const p = patches.get(path);
      if (p?.failed) patches.set(path, { ...p, failed: false, error: null });
    },
    reset() {
      visit++;
      patches.clear();
      loading.clear();
    },
  };
}

// A file as a row that opens its lines. The box for the lines is always in
// the page, so the button can name it whether it is open or not.
// `focusKey`: for a list where one path can have more than one row.
export function fileItem({ file, open, tag, panelId, onToggle, body, focusKey = `file:${file.path}` }) {
  const known = file.added !== null && file.removed !== null;
  return h(
    "li",
    { class: "file-item" },
    h(
      "button",
      { class: "file file-toggle", type: "button", "aria-expanded": String(open), "aria-controls": panelId, dataset: { focusKey }, onclick: onToggle },
      icon("chevron"),
      diffBar(known ? file.added : 0, known ? file.removed : 0),
      pathLabel(file.path),
      tag ? h("span", { class: "file-tag", dataset: tag.tone ? { tone: tag.tone } : {} }, tag.label) : null,
      known ? diffNumbers(file.added, file.removed) : null,
    ),
    h("div", { id: panelId, hidden: !open }, open ? body : null),
  );
}

// A rebuilt box starts at its top; put it back where the reader was.
export function rebuild(holder, signature, build) {
  const at = new Map([...holder.querySelectorAll(".patch")].map((el) => [el.dataset.path, [el.scrollTop, el.scrollLeft]]));
  if (!renderInto(holder, signature, build)) return false;
  for (const el of holder.querySelectorAll(".patch")) {
    const was = at.get(el.dataset.path);
    if (was) [el.scrollTop, el.scrollLeft] = was;
  }
  return true;
}
