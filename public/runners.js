// The Runners view: what is running on the computer right now.
import { h, icon, renderInto, timeLabel } from "/ui.js";

const POLL_TIMEOUT_MS = 6000;
const ICON = { server: "terminal", script: "implementer", app: "walker", emulator: "walker" };
// Ports are links only on the computer itself; elsewhere localhost is another machine.
const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);

export function setupRunners({ emptyState, skeletonRows, unreachable }) {
  const list = document.getElementById("runners-list");
  const count = document.getElementById("count-runners");
  let data = null;
  let problem = null;
  let busy = false;

  function port(runner, number) {
    if (!isLocal) return h("span", { class: "runner-port" }, `:${number}`);
    return h(
      "a",
      {
        class: "runner-port",
        href: `http://localhost:${number}`,
        target: "_blank",
        rel: "noopener noreferrer",
        "aria-label": `Open port ${number} of ${runner.label}`,
        dataset: { focusKey: `port:${runner.id}:${number}` },
      },
      `:${number}`,
      icon("external"),
    );
  }

  function row(runner) {
    const where = runner.folder ? (runner.inside ? `${runner.folder} / ${runner.inside}` : runner.folder) : runner.detail;
    return h(
      "li",
      { class: "row runner" },
      h("span", { class: "row-icon", dataset: { status: "running" } }, icon(ICON[runner.kind] ?? "terminal")),
      h(
        "span",
        { class: "row-text" },
        h("span", { class: "row-title", title: runner.label }, runner.label),
        where ? h("span", { class: "row-sub", title: where }, where) : null,
        runner.branch ? h("span", { class: "runner-branch mono", title: runner.branch }, icon("branch"), h("span", null, runner.branch)) : null,
      ),
      h(
        "span",
        { class: "row-side" },
        runner.ports.length ? h("span", { class: "runner-ports" }, runner.ports.map((p) => port(runner, p))) : null,
        h("span", { class: "row-time" }, "Up ", timeLabel("elapsed", runner.startedAt)),
      ),
    );
  }

  function render() {
    count.textContent = data?.supported ? String(data.runners.length) : "";
    renderInto(list, JSON.stringify([data, problem]), () => {
      if (problem === "forbidden") {
        return emptyState({ iconName: "key", title: "Not for this login", body: "Only a login that may start runs can see what is running." });
      }
      if (problem && !data) return unreachable();
      if (!data) return skeletonRows(4, "skeleton-row");
      if (!data.supported) return emptyState({ iconName: "terminal", title: "Linux only for now", body: "This page can't read running programs on this system yet." });
      if (!data.runners.length) {
        return emptyState({ iconName: "terminal", title: "Nothing is running", body: "Start a dev server, a watcher or an emulator and it shows up here." });
      }
      return h("ul", { class: "rows" }, data.runners.map(row));
    });
  }

  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch("/api/runners", { cache: "no-store", signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
      if (res.status === 403) {
        data = null;
        problem = "forbidden";
      } else {
        if (!res.ok) throw new Error(`runners ${res.status}`);
        data = await res.json();
        problem = null;
      }
    } catch {
      problem = "offline"; // The last list stays; the header already says Offline.
    } finally {
      busy = false;
    }
    render();
  }

  render();
  return { poll };
}
