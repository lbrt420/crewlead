// The Changes tab: what the agents changed, live while they write. The newest
// edit follows them on top; every file in the list opens its own lines.

import { h, icon, plural, renderInto, tabNote, text, timeLabel } from "/ui.js";

const TIMEOUT_MS = 20_000;
const LINES_MAX = 1500;

const isActive = (run) => run.status === "running" || run.status === "queued";
const isTestPath = (path) => /tests?\//.test(path) || /\.test\.[cm]?[jt]sx?$/.test(path) || /_test\.dart$/.test(path);

function diffBar(added, removed) {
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

function diffNumbers(added, removed) {
  return h(
    "span",
    { class: "diff-numbers" },
    h("span", { class: "diff-add" }, `+${added}`, h("span", { class: "sr-only" }, " lines added")),
    h("span", { class: "diff-del" }, `\u2212${removed}`, h("span", { class: "sr-only" }, " lines removed")),
  );
}

const sumFiles = (files) => files.reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), { added: 0, removed: 0 });

function pathLabel(path) {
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

export function setupChanges({ panel, onCount }) {
  const dom = { totals: h("div"), latest: h("section", { class: "latest", "aria-label": "Newest edit", hidden: true }), list: h("ul", { class: "files", "aria-label": "Changed files" }), rest: h("div") };
  panel.append(dom.totals, dom.latest, dom.list, dom.rest);

  let run = null;
  let allowed = false;
  // What the server read from the code itself; null until it did.
  let seen = null;
  let problem = null;
  let busy = false;
  let visit = 0;
  // The state of the run the last answer belongs to: a finished run is read once.
  let readAs = null;
  let latestPath = null;
  const opened = new Set();
  // path → { stamp, rows, cut, before, error, failed }
  const patches = new Map();
  const loading = new Set();

  const stateOf = (r) => `${r.id}@${r.startedAt}:${r.status}:${r.commits.length}`;
  const stampOf = (f) => `${f.added}:${f.removed}:${f.editedAt}`;
  // A merged branch differs in nothing; the run still knows its files.
  const files = () => (seen?.files.length ? seen.files : run.files);
  const newest = () => (seen?.live ? seen.files.reduce((a, f) => (f.editedAt && !f.binary && f.editedAt > (a?.editedAt ?? "") ? f : a), null) : null);
  const readable = () => allowed && Boolean(seen?.files.length);

  async function get(url) {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
    if (!res) throw new Error("No answer from the dashboard server.");
    const body = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(text(body?.message) ?? `The server refused it (${res.status}).`), { code: body?.error });
    return body;
  }

  async function poll() {
    if (!run || !allowed || busy || panel.hidden || !panel.offsetParent) return;
    // Lines that failed to load get their next try here, never sooner.
    const failed = [...patches.values()].filter((p) => p.failed);
    for (const p of failed) p.failed = false;
    const state = stateOf(run);
    if (failed.length) paint();
    if (!isActive(run) && readAs === state) return;
    busy = true;
    const mine = visit;
    try {
      const got = await get(`/api/runs/${encodeURIComponent(run.id)}/changes`);
      if (mine !== visit) return;
      seen = got;
      problem = null;
      readAs = state;
    } catch (err) {
      if (mine !== visit) return;
      problem = err.message;
      // Nothing brings a deleted branch back; anything else may pass.
      if (err.code === "no_branch") readAs = state;
    } finally {
      busy = false;
    }
    paint();
    onCount();
  }

  async function load(file) {
    const stamp = stampOf(file);
    const known = patches.get(file.path);
    if (known?.failed || known?.stamp === stamp || loading.has(file.path)) return;
    loading.add(file.path);
    const mine = visit;
    let next;
    try {
      const got = await get(`/api/runs/${encodeURIComponent(run.id)}/changes/file?path=${encodeURIComponent(file.path)}`);
      next = { stamp, rows: parsePatch(got.patch), cut: got.cut, before: known?.rows ? new Set(known.rows.map((r) => r.kind + r.text)) : null, error: null };
    } catch (err) {
      next = { ...(known ?? { rows: null }), stamp: null, error: err.message, failed: true };
    }
    if (mine !== visit) return;
    loading.delete(file.path);
    patches.set(file.path, next);
    paint();
  }

  function patchBox(file) {
    const p = patches.get(file.path);
    if (file.binary) return h("p", { class: "patch-note" }, "Not a text file.");
    if (!p?.rows) return h("p", { class: "patch-note" }, p?.error ?? "Loading the lines");
    if (!p.rows.length) return h("p", { class: "patch-note" }, "No lines to show.");
    const cut = p.cut || p.rows.length > LINES_MAX;
    return [
      h("div", { class: "patch", tabindex: "0", role: "region", "aria-label": `Changes in ${file.path}`, dataset: { focusKey: `patch:${file.path}`, path: file.path } }, h("div", { class: "patch-rows" }, patchRows(p.rows, p.before))),
      cut ? h("p", { class: "patch-note" }, "Only the first part is shown. This file changed a lot.") : null,
    ];
  }

  // A rebuilt box starts at its top; put it back where the reader was.
  function rebuild(holder, signature, build) {
    const at = new Map([...holder.querySelectorAll(".patch")].map((el) => [el.dataset.path, [el.scrollTop, el.scrollLeft]]));
    if (!renderInto(holder, signature, build)) return false;
    for (const el of holder.querySelectorAll(".patch")) {
      const was = at.get(el.dataset.path);
      if (was) [el.scrollTop, el.scrollLeft] = was;
    }
    return true;
  }

  function paintLatest() {
    const reading = dom.latest.matches(":hover, :focus-within");
    // Nobody loses the file they are reading to a newer one.
    const file = (reading && seen?.live && seen.files.find((f) => f.path === latestPath)) || newest();
    dom.latest.hidden = !file;
    latestPath = file?.path ?? null;
    if (!file) return;
    void load(file);
    const p = patches.get(file.path);
    const drawn = rebuild(dom.latest, JSON.stringify([file, p?.stamp, p?.error]), () => [
      h("header", { class: "latest-head" }, h("span", { class: "latest-dot", "aria-hidden": "true" }), h("h3", null, "Newest edit"), timeLabel("relative", file.editedAt, "latest-time"), diffNumbers(file.added, file.removed), pathLabel(file.path)),
      patchBox(file),
    ]);
    // Follows the writing, unless someone is reading here.
    if (!drawn || reading) return;
    const box = dom.latest.querySelector(".patch");
    const row = box?.querySelector('[data-fresh="true"]') ?? (p?.before ? null : box?.querySelector('[data-kind="add"], [data-kind="del"]'));
    if (row) box.scrollTop = Math.max(0, row.offsetTop - 48);
  }

  function fileRow(file) {
    const open = opened.has(file.path);
    const parts = [diffBar(file.added, file.removed), pathLabel(file.path), isTestPath(file.path) ? h("span", { class: "file-tag" }, "test") : null, diffNumbers(file.added, file.removed)];
    if (!readable()) return h("li", { class: "file" }, parts);
    return h(
      "li",
      { class: "file-item" },
      h("button", { class: "file file-toggle", type: "button", "aria-expanded": String(open), dataset: { focusKey: `file:${file.path}` }, onclick: () => toggle(file.path) }, icon("chevron"), parts),
      open ? patchBox(file) : null,
    );
  }

  function toggle(path) {
    if (!opened.delete(path)) opened.add(path);
    paint();
  }

  function paint() {
    if (!run) return void [dom.totals, dom.list, dom.rest].forEach((el) => renderInto(el, "none", () => null));
    const all = files();
    const tests = all.filter((f) => isTestPath(f.path));
    const code = all.filter((f) => !isTestPath(f.path));
    const total = seen?.files.length ? seen.total : all.length;
    renderInto(dom.totals, JSON.stringify([all.map((f) => [f.path, f.added, f.removed]), total, run.status, run.commits.length, seen?.live, problem]), () => {
      if (!all.length && !run.commits.length) {
        return tabNote({
          iconName: "commit",
          title: isActive(run) ? "No changes yet" : "This run made no changes",
          body: problem ?? (isActive(run) ? "The code shows here while the agents write it." : null),
        });
      }
      if (!all.length) return h("p", { class: "muted-note" }, "This run did not record its file list.");
      const sum = sumFiles(all);
      const part = (label, kind, list) => {
        const s = sumFiles(list);
        return h("span", { class: "change-part" }, h("span", { class: "change-kind", dataset: { kind } }, label), plural(list.length, "file"), diffNumbers(s.added, s.removed));
      };
      return h(
        "div",
        { class: "change-totals" },
        h("p", { class: "change-total" }, `${plural(total, "file")} changed`, diffNumbers(sum.added, sum.removed)),
        h("p", { class: "change-split" }, part("Code", "code", code), part("Tests", "test", tests)),
        total > all.length ? h("p", { class: "change-split" }, `The first ${all.length} are listed.`) : null,
        problem && isActive(run) ? h("p", { class: "change-split" }, `Not live right now. ${problem}`) : null,
      );
    });
    paintLatest();
    const shown = [...code, ...tests];
    for (const f of shown) if (readable() && opened.has(f.path) && !f.binary) void load(f);
    rebuild(dom.list, JSON.stringify([readable(), shown.map((f) => [f.path, f.added, f.removed, opened.has(f.path) && [patches.get(f.path)?.stamp, patches.get(f.path)?.error]])]), () => shown.map(fileRow));
    renderInto(dom.rest, JSON.stringify(run.commits), () =>
      run.commits.length
        ? h(
            "section",
            { class: "commit-block" },
            h("h3", { class: "tab-heading" }, plural(run.commits.length, "commit")),
            h("ul", { class: "commits" }, run.commits.map((c) => h("li", { class: "commit" }, h("span", { class: "commit-sha" }, c.sha.slice(0, 7)), h("span", { class: "commit-subject" }, c.subject)))),
          )
        : null,
    );
  }

  return {
    poll,
    count: () => (run ? (seen?.files.length ? seen.total : run.files.length) || run.commits.length : 0),
    render(nextRun, canRead) {
      if (nextRun?.id !== run?.id) {
        visit++;
        seen = null;
        problem = null;
        readAs = null;
        opened.clear();
        patches.clear();
        loading.clear();
      }
      run = nextRun;
      allowed = canRead;
      paint();
    },
  };
}
