// The Runners view: what is running on the computer right now.
import { h, icon, renderInto, statusPill, timeLabel } from "/ui.js";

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

  // The one shared agent phone: who has it, who is next, and whether a run
  // can get it at all. Not ready wins: a run that asks is refused anyway.
  function phoneBlock(phone) {
    const problems = Array.isArray(phone.problems) ? phone.problems.filter((p) => typeof p === "string" && p.trim()) : [];
    const waiting = Array.isArray(phone.waiting) ? phone.waiting.map((w) => w?.runId).filter(Boolean) : [];
    const holder = phone.holder?.runId ? phone.holder : null;
    const mode = !phone.ready ? "failed" : holder ? "running" : "done";
    const label = !phone.ready ? "Not ready" : holder ? `In use by ${holder.runId}` : "Free";
    const since = mode === "running" ? timeLabel("elapsed", holder.since) : null;
    const device = typeof phone.avd === "string" ? phone.avd.replaceAll("_", " ").trim() : "";
    return h(
      "section",
      { class: "agent-phone", "aria-label": "Agent phone" },
      h(
        "div",
        { class: "agent-phone-head" },
        h("span", { class: "row-icon", dataset: { status: mode } }, icon("walker")),
        h(
          "span",
          { class: "row-text" },
          h("span", { class: "row-title" }, "Agent phone"),
          device ? h("span", { class: "row-sub", title: device }, device) : null,
        ),
        h("span", { class: "row-side" }, statusPill(mode, label), since ? h("span", { class: "row-time" }, "For ", since) : null),
      ),
      h(
        "div",
        { class: "agent-phone-body" },
        mode === "failed" ? h("ul", { class: "agent-phone-problems" }, problems.length ? problems.map((p) => h("li", null, p)) : h("li", null, "The phone is not set up yet.")) : null,
        mode === "running" && waiting.length ? h("p", { class: "agent-phone-line" }, "Next in line: ", waiting.join(", ")) : null,
        phone.isolated
          ? h("p", { class: "agent-phone-line agent-phone-quiet" }, "Own network: the app reaches only its run's backend")
          : h("p", { class: "agent-phone-unsafe" }, icon("alert"), "Unsafe mode: the phone shares this computer's network"),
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
      const phone = data.phone && typeof data.phone === "object" ? phoneBlock(data.phone) : null;
      if (!data.runners.length) {
        // The full height empty state would push the phone out of sight.
        if (phone) return [phone, h("p", { class: "muted-note agent-phone-after" }, "Nothing else is running. Start a dev server, a watcher or an emulator and it shows up here.")];
        return emptyState({ iconName: "terminal", title: "Nothing is running", body: "Start a dev server, a watcher or an emulator and it shows up here." });
      }
      return [phone, h("ul", { class: "rows" }, data.runners.map(row))];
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
