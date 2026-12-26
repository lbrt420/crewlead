// The Changes tab: what the agents changed, live while they write. The newest
// edit follows them on top; every file in the list opens its own lines.

import { h, plural, renderInto, tabNote, timeLabel } from "/ui.js";
import { diffBar, diffNumbers, fileItem, getJson, patchStore, pathLabel, rebuild } from "/diff.js";

const isActive = (run) => run.status === "running" || run.status === "queued";
const isTestPath = (path) => /tests?\//.test(path) || /\.test\.[cm]?[jt]sx?$/.test(path) || /_test\.dart$/.test(path);

const sumFiles = (files) => files.reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), { added: 0, removed: 0 });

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
  const patches = patchStore(() => paint());

  const stateOf = (r) => `${r.id}@${r.startedAt}:${r.status}:${r.commits.length}`;
  const stampOf = (f) => `${f.added}:${f.removed}:${f.editedAt}`;
  // A merged branch differs in nothing; the run still knows its files.
  const files = () => (seen?.files.length ? seen.files : run.files);
  const newest = () => (seen?.live ? seen.files.reduce((a, f) => (f.editedAt && !f.binary && f.editedAt > (a?.editedAt ?? "") ? f : a), null) : null);
  const readable = () => allowed && Boolean(seen?.files.length);

  async function poll() {
    if (!run || !allowed || busy || panel.hidden || !panel.offsetParent) return;
    // Lines that failed to load get their next try here, never sooner.
    const retried = patches.retryFailed();
    const state = stateOf(run);
    if (retried) paint();
    if (!isActive(run) && readAs === state) return;
    busy = true;
    const mine = visit;
    try {
      const got = await getJson(`/api/runs/${encodeURIComponent(run.id)}/changes`);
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

  const load = (file) => patches.load(run.id, file, stampOf(file));
  const patchBox = (file) => patches.box(file);

  function paintLatest() {
    const reading = dom.latest.matches(":hover, :focus-within");
    // Nobody loses the file they are reading to a newer one.
    const file = (reading && seen?.live && seen.files.find((f) => f.path === latestPath)) || newest();
    dom.latest.hidden = !file;
    latestPath = file?.path ?? null;
    if (!file) return;
    void load(file);
    const p = patches.get(file.path);
    const drawn = rebuild(dom.latest, JSON.stringify([file, patches.sign(file.path)]), () => [
      h("header", { class: "latest-head" }, h("span", { class: "latest-dot", "aria-hidden": "true" }), h("h3", null, "Newest edit"), timeLabel("relative", file.editedAt, "latest-time"), diffNumbers(file.added, file.removed), pathLabel(file.path)),
      patchBox(file),
    ]);
    // Follows the writing, unless someone is reading here.
    if (!drawn || reading) return;
    const box = dom.latest.querySelector(".patch");
    const row = box?.querySelector('[data-fresh="true"]') ?? (p?.before ? null : box?.querySelector('[data-kind="add"], [data-kind="del"]'));
    if (row) box.scrollTop = Math.max(0, row.offsetTop - 48);
  }

  function fileRow(file, index) {
    const open = opened.has(file.path);
    const parts = [diffBar(file.added, file.removed), pathLabel(file.path), isTestPath(file.path) ? h("span", { class: "file-tag" }, "test") : null, diffNumbers(file.added, file.removed)];
    if (!readable()) return h("li", { class: "file" }, parts);
    return fileItem({ file, open, tag: isTestPath(file.path) ? { label: "test" } : null, panelId: `changes-lines-${index}`, onToggle: () => toggle(file.path), body: patchBox(file) });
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
    rebuild(dom.list, JSON.stringify([readable(), shown.map((f) => [f.path, f.added, f.removed, opened.has(f.path) && patches.sign(f.path)])]), () => shown.map(fileRow));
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
        patches.reset();
      }
      run = nextRun;
      allowed = canRead;
      paint();
    },
  };
}
