// The files a held back push is about, listed inside its amber box. Each row
// opens that file's lines, so the owner reads the change before "Push anyway".
// The independent check's findings use the same rows, one per finding.

import { h, plural } from "/ui.js";
import { fileItem, patchStore } from "/diff.js";

const SHOWN_MAX = 8;

// `onChange` redraws the page; `focus` moves focus to a key inside it.
// `name` keeps the rows of two lists on one page apart. A file may carry a
// `key` of its own when the same path can show up in more than one row.
export function setupHeldFiles({ onChange, focus, name = "held", max = SHOWN_MAX }) {
  const lines = patchStore(onChange);
  let reading = null;
  // run id → path → open, only for rows the owner opened or closed by hand.
  const chosen = new Map();

  // A run that went on after a change request has other lines on its branch.
  const stampOf = (run) => `${run.startedAt}:${run.iteration}:${run.commits.length}`;
  const shown = (held) => held.files.slice(0, max);
  const keyOf = (f) => f.key ?? f.path;
  // One file is the whole story, so it starts open.
  const isOpen = (run, held, f) => chosen.get(run.id)?.get(keyOf(f)) ?? held.total === 1;

  function toggle(run, held, f) {
    const mine = chosen.get(run.id) ?? new Map();
    mine.set(keyOf(f), !isOpen(run, held, f));
    chosen.set(run.id, mine);
    onChange();
  }

  // One row with its lines. `i` only has to be unique within this list.
  function item(run, held, f, i) {
    const focusKey = `${name}-file:${keyOf(f)}`;
    return fileItem({
      file: { path: f.path, ...counts(run, f.path) },
      open: isOpen(run, held, f),
      tag: f.reason ? { label: f.reason, tone: "warn" } : null,
      panelId: `${name}-lines-${run.id}-${i}`,
      focusKey,
      onToggle: () => toggle(run, held, f),
      body: lines.box(f, {
        onRetry: () => {
          lines.retry(f.path);
          onChange();
          // The button is gone with the error; its row is the nearest thing.
          focus(focusKey);
        },
      }),
    });
  }

  // The run file lists what it changed; a file missing there is counted from its lines.
  function counts(run, path) {
    const listed = run.files.find((f) => f.path === path);
    if (listed) return listed;
    const rows = lines.get(path)?.rows;
    // Nothing to count also when the lines came back empty.
    if (!rows?.length) return { added: null, removed: null };
    return { added: rows.filter((r) => r.kind === "add").length, removed: rows.filter((r) => r.kind === "del").length };
  }

  return {
    // Before every draw: reads the lines of the rows that are open.
    sync(run, held) {
      // Lines of another run or an earlier attempt must never stand in for these.
      const now = `${run.id}@${stampOf(run)}`;
      if (now !== reading) {
        reading = now;
        lines.reset();
      }
      for (const f of shown(held)) if (isOpen(run, held, f)) void lines.load(run.id, f, stampOf(run));
    },

    // Everything the list draws from that is not in the run itself.
    signature(run, held) {
      return shown(held).map((f) => [isOpen(run, held, f), lines.sign(f.path), lines.get(f.path)?.rows?.length ?? null]);
    },

    item,

    view(run, held) {
      const rest = held.total - shown(held).length;
      return [
        h(
          "ul",
          { class: "files held-files", "aria-label": "Files to read before pushing" },
          shown(held).map((f, i) => item(run, held, f, i)),
        ),
        rest > 0 ? h("p", { class: "held-more" }, `${plural(rest, "more file")} ${rest === 1 ? "is" : "are"} flagged. The Changes tab lists every file of this run.`) : null,
      ];
    },
  };
}
