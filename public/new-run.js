// "New run" flow: pick a Linear issue, confirm, start the agent.
// Issue text comes from Linear, so it only ever goes through textContent.

import { settingsLinkParts } from "/ui.js";
import { roundsOf } from "/workflow-rules.js";
import { isWalked, library, namedSteps, NOT_WALKED, sentTo, workflowSelect } from "/workflows.js";

const SEARCH_DEBOUNCE_MS = 300;
// The server itself waits up to 15 s for Linear before it answers.
const ISSUES_TIMEOUT_MS = 20_000;
// Starting fetches the issue, checks git and opens tmux before it answers.
const START_TIMEOUT_MS = 45_000;
const SERVER_LIST_CAP = 250;
const MAX_LABELS = 3;
const READY_LABEL = "ready-for-agent";

const SUB = {
  pick: "Step 1 of 2. Pick a Linear issue for the agent.",
  confirm: "Step 2 of 2. Check the plan and start.",
};

// What the list shows when Linear or the server fails, by error code.
const LIST_ERRORS = {
  linear_auth: {
    title: "Linear rejected the API key",
    body: "Check LINEAR_API_KEY in ~/.config/crewlead/env, then restart the dashboard.",
  },
  linear_unreachable: {
    title: "Could not reach Linear",
    body: "The dashboard server could not connect to Linear. Check the connection and try again.",
  },
  linear_error: {
    title: "Linear returned an error",
    body: "Nothing is wrong on this page. Try again in a moment.",
  },
  timeout: {
    title: "Linear is taking too long",
    body: "No answer from the dashboard server yet. Try again in a moment.",
  },
  network: {
    title: "Can't reach the dashboard server",
    body: "Check that it is still running, then try again.",
  },
  unknown: {
    title: "Could not load the issues",
    body: "The dashboard server answered with an error. Try again in a moment.",
  },
};

// Only for answers that arrive without a message of their own.
const START_ERRORS = {
  forbidden: "This login is not allowed to start runs.",
  bad_issue_id: "The server did not accept this issue id.",
  bad_json: "The server could not read the request.",
  internal: "The server hit an error. Check the Runs list before trying again.",
};
// Added after the server message where that alone does not say what to do.
const START_HINTS = {
  at_capacity: "Raise the limit in Settings or wait for a run to finish.",
  already_running: "Open it from the Runs list.",
};
const START_NO_ANSWER = "No answer from the dashboard server. Check the Runs list before trying again.";

export function setupNewRun({ h, icon, idChip, modelBadge, timeLabel, safeUrl, text, getRuns, onStarted }) {
  const $ = (id) => document.getElementById(id);
  const dom = {
    button: $("new-run"),
    dialog: $("new-run-dialog"),
    close: $("new-run-close"),
    sub: $("new-run-sub"),
    pick: $("new-run-pick"),
    tools: $("new-run-tools"),
    search: $("new-run-search"),
    busy: $("new-run-busy"),
    ready: $("new-run-ready"),
    list: $("new-run-list"),
    count: $("new-run-count"),
    confirm: $("new-run-confirm"),
  };

  let capabilities = null;
  const view = {
    step: "pick",
    // idle | loading | ready | error | setup
    status: "idle",
    issues: [],
    error: null,
    selected: null,
    // Null means the owner's default.
    workflowId: null,
    submitting: false,
  };
  // Live parts of the confirm step, updated in place while a start is in flight.
  let confirmParts = null;

  // ---------- data ----------

  function normalizeIssue(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = text(raw.id);
    if (!id || !/^[A-Z][A-Z0-9]{0,9}-\d+$/.test(id)) return null;
    return {
      id,
      title: text(raw.title) ?? "Untitled issue",
      url: safeUrl(raw.url),
      status: text(raw.status),
      priority: text(raw.priority),
      labels: Array.isArray(raw.labels) ? raw.labels.map(text).filter(Boolean) : [],
      updatedAt: text(raw.updatedAt),
    };
  }

  let controller = null;
  let debounceTimer = null;

  async function loadIssues() {
    clearTimeout(debounceTimer);
    // A newer search always wins: the older answer is dropped unread.
    controller?.abort();
    controller = null;
    if (capabilities && !capabilities.linearConfigured) {
      view.status = "setup";
      renderPick();
      return;
    }

    const mine = new AbortController();
    controller = mine;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      mine.abort();
    }, ISSUES_TIMEOUT_MS);
    view.status = "loading";
    renderPick();

    const params = new URLSearchParams();
    const q = dom.search.value.trim();
    if (q) params.set("q", q);
    if (dom.ready.checked) params.set("ready", "1");

    try {
      const res = await fetch(`/api/linear/issues?${params}`, { cache: "no-store", signal: mine.signal });
      const body = await res.json().catch(() => null);
      if (controller !== mine) return;
      if (res.ok && Array.isArray(body)) {
        view.issues = body.map(normalizeIssue).filter(Boolean);
        view.status = "ready";
        view.error = null;
      } else if (body?.error === "linear_not_configured") {
        view.status = "setup";
        view.issues = [];
      } else {
        view.status = "error";
        // Dropped so a retry shows placeholders, not a dimmed error card.
        view.issues = [];
        view.error = { code: text(body?.error) ?? "unknown", message: text(body?.message) };
      }
    } catch {
      if (controller !== mine) return;
      view.status = "error";
      view.issues = [];
      view.error = { code: timedOut ? "timeout" : "network", message: null };
    } finally {
      clearTimeout(timer);
    }
    controller = null;
    renderPick();
  }

  function scheduleLoad() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(loadIssues, SEARCH_DEBOUNCE_MS);
  }

  function stopLoading() {
    clearTimeout(debounceTimer);
    controller?.abort();
    controller = null;
  }

  // ---------- small pieces ----------

  function statusTone(status) {
    if (/progress|started|review|doing/i.test(status)) return "active";
    if (/todo|to do|ready|next/i.test(status)) return "open";
    return "idle";
  }

  function statusTag(status) {
    if (!status) return null;
    return h(
      "span",
      { class: "tag" },
      h("span", { class: "tag-dot", dataset: { tone: statusTone(status) }, "aria-hidden": "true" }),
      status,
    );
  }

  const PRIORITY_LEVEL = { urgent: 4, high: 3, medium: 2, low: 1 };

  function priorityTag(priority) {
    if (!priority) return null;
    const level = PRIORITY_LEVEL[priority.toLowerCase()] ?? 0;
    return h(
      "span",
      { class: "tag prio", dataset: { level: String(level) } },
      h("span", { class: "prio-bars", "aria-hidden": "true" }, h("i"), h("i"), h("i")),
      priority,
    );
  }

  function labelChips(labels) {
    // The ready label leads so it never falls behind the "+2".
    const sorted = [...labels].sort((a, b) => Number(isReady(b)) - Number(isReady(a)));
    const shown = sorted.slice(0, MAX_LABELS);
    const rest = sorted.slice(MAX_LABELS);
    return [
      shown.map((label) => h("span", { class: "label-chip", dataset: { ready: String(isReady(label)) } }, label)),
      rest.length
        ? h("span", { class: "label-chip", title: rest.join(", ") }, `+${rest.length}`, h("span", { class: "sr-only" }, ` more: ${rest.join(", ")}`))
        : null,
    ];
  }

  const isReady = (label) => label.toLowerCase() === READY_LABEL;

  function notice({ iconName, tone, title, body, action }) {
    return h(
      "div",
      { class: "sheet-notice", dataset: { tone: tone ?? "neutral" } },
      h("span", { class: "empty-icon" }, icon(iconName)),
      h("h3", { class: "sheet-notice-title" }, title),
      h("p", { class: "sheet-notice-body" }, body),
      action ?? null,
    );
  }

  // ---------- step 1: pick ----------

  function issueRow(issue) {
    const select = h(
      "button",
      { class: "row-main issue-main", type: "button", dataset: { issueId: issue.id }, onclick: () => choose(issue) },
      h(
        "span",
        { class: "row-text" },
        h("span", { class: "row-heading" }, idChip(issue.id), h("span", { class: "row-title", title: issue.title }, issue.title)),
        h("span", { class: "issue-meta" }, statusTag(issue.status), priorityTag(issue.priority), labelChips(issue.labels)),
      ),
      issue.updatedAt
        ? h("span", { class: "row-side" }, h("span", { class: "sr-only" }, "Updated "), timeLabel("relative", issue.updatedAt, "row-time"))
        : null,
    );
    // A sibling of the button, not a child: the link must not select the row.
    const link = issue.url
      ? h(
          "a",
          {
            class: "icon-button issue-link",
            href: issue.url,
            target: "_blank",
            rel: "noopener noreferrer",
            title: "Open in Linear",
            "aria-label": `Open ${issue.id} in Linear (new tab)`,
          },
          icon("external"),
        )
      : null;
    return h("li", { class: "row issue-row" }, select, link);
  }

  function setupHint() {
    return notice({
      iconName: "key",
      title: "Linear is not connected",
      body: [
        "Add ",
        h("code", { class: "inline-code" }, "LINEAR_API_KEY"),
        " to ",
        h("code", { class: "inline-code" }, "~/.config/crewlead/env"),
        " and restart the dashboard.",
      ],
    });
  }

  function listError() {
    const copy = LIST_ERRORS[view.error?.code] ?? LIST_ERRORS.unknown;
    return notice({
      iconName: "alert",
      tone: "failed",
      title: view.error?.message ?? copy.title,
      body: copy.body,
      action: h("button", { class: "btn btn-ghost", type: "button", onclick: loadIssues }, "Try again"),
    });
  }

  function emptyList() {
    const filtered = dom.ready.checked;
    return notice({
      iconName: "search",
      title: "No open issues match",
      body: filtered
        ? "Only issues labelled ready-for-agent are listed. Turn the filter off to see every open issue."
        : "Try a different title or an issue number like 390.",
    });
  }

  function countText() {
    if (view.status !== "ready" || view.issues.length === 0) return "";
    const n = view.issues.length;
    // The server caps the list, so a full page may be hiding more.
    if (n >= SERVER_LIST_CAP) return `Showing the ${SERVER_LIST_CAP} most recently updated. Search to narrow it down.`;
    return `${n} open ${n === 1 ? "issue" : "issues"}`;
  }

  function renderPick() {
    const { status } = view;
    const loading = status === "loading";
    // The first load shows placeholders; later ones keep the old rows dimmed.
    const refreshing = loading && view.issues.length > 0;
    const active = document.activeElement;
    const hadFocus = dom.list.contains(active) || dom.tools.contains(active);

    dom.tools.hidden = status === "setup";
    dom.busy.hidden = !loading;
    dom.list.setAttribute("aria-busy", String(loading));
    dom.list.dataset.stale = String(refreshing);

    if (!refreshing) {
      let content;
      if (status === "setup") content = setupHint();
      else if (status === "error") content = listError();
      else if (loading || status === "idle") {
        content = Array.from({ length: 6 }, (_, i) =>
          h("div", { class: "skeleton skeleton-row", style: `animation-delay:${i * 90}ms`, "aria-hidden": "true" }),
        );
      } else if (view.issues.length === 0) content = emptyList();
      else content = h("ul", { class: "rows", "aria-label": "Open issues" }, view.issues.map(issueRow));
      dom.list.replaceChildren(...[content].flat());
      dom.list.scrollTop = 0;
    }

    const count = countText();
    if (dom.count.textContent !== count) dom.count.textContent = count;
    dom.count.hidden = !count;

    // A rebuilt list drops the focused row or Retry button, and the setup
    // hint hides the search field. Park focus on something that still exists
    // instead of letting it fall out of the dialog.
    const now = document.activeElement;
    const kept = dom.list.contains(now) || (!dom.tools.hidden && dom.tools.contains(now));
    if (hadFocus && !kept) (dom.tools.hidden ? dom.close : dom.search).focus();
  }

  function rowButtons() {
    return [...dom.list.querySelectorAll(".issue-main")];
  }

  // Arrow keys walk the list from the search field, like a combobox.
  dom.pick.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = rowButtons();
    if (!rows.length) return;
    const index = rows.indexOf(document.activeElement);
    const fromSearch = document.activeElement === dom.search;
    if (index === -1 && !fromSearch) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? index + 1 : index - 1;
    if (next < 0) dom.search.focus();
    else rows[Math.min(next, rows.length - 1)].focus();
  });

  dom.search.addEventListener("input", scheduleLoad);
  dom.search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      loadIssues();
    }
  });
  dom.ready.addEventListener("change", loadIssues);

  // ---------- step 2: confirm ----------

  function plannedSteps(workflow) {
    const steps = [{ label: "Setup", who: "host" }, ...namedSteps(workflow.steps), { label: "Pull request", who: "host" }];
    const at = (kind) => steps.findIndex((s) => s.kind === kind);
    const repeats = (i) => roundsOf(workflow) > 1 && i >= at("implement") && i <= at("walkthrough");
    return h(
      "ol",
      { class: "plan", "aria-label": "What the run does", tabindex: "0", style: `--plan-steps:${steps.length}`, dataset: { long: steps.length > 7 ? "true" : null, steps: String(steps.length) } },
      steps.map((step, i) =>
        h(
          "li",
          { class: "plan-step", dataset: { loop: repeats(i) ? "true" : null } },
          h("span", { class: "plan-node", "aria-hidden": "true" }),
          h("span", { class: "plan-label" }, step.label),
          step.who ? h("span", { class: "plan-who" }, step.who) : modelBadge(step.kind === "check" ? step.model : capabilities?.models?.find((m) => m.id === step.model)?.short),
        ),
      ),
    );
  }

  // Redrawn when the pick changes or the list arrives.
  function paintWorkflow() {
    if (!confirmParts) return;
    const workflow = library.pick(view.workflowId);
    if (!workflow) {
      confirmParts.block.replaceChildren(h("p", { class: "field-hint" }, library.error ?? "Loading workflows"));
      return;
    }
    const had = document.activeElement?.id === "new-run-workflow";
    const select = workflowSelect({
      id: "new-run-workflow", value: workflow.id, disabled: view.submitting,
      onChange: (id) => {
        view.workflowId = id;
        paintWorkflow();
      },
    });
    const note = isWalked(workflow)
      ? roundsOf(workflow) > 1 ? `Repeats from Implement when the walkthrough finds a problem, up to ${roundsOf(workflow)} rounds in all.` : null
      : NOT_WALKED;
    confirmParts.block.replaceChildren(
      h("div", { class: "field" }, h("label", { class: "field-label", for: select.id }, icon("orchestration"), "Workflow"), select),
      plannedSteps(workflow),
      ...(note ? [h("p", { class: "plan-loop-note" }, icon(isWalked(workflow) ? "back" : "alert"), note)] : []),
      ...(sentTo(workflow) ? [h("p", { class: "plan-loop-note" }, icon("external"), sentTo(workflow))] : []),
    );
    if (had) select.focus();
  }
  library.listeners.add(() => dom.dialog.open && view.step === "confirm" && !view.submitting && paintWorkflow());

  function capacityNote(issue) {
    const active = (getRuns() ?? []).filter((run) => run.status === "running" || run.status === "queued");
    if (active.some((run) => run.id === issue.id)) return `${issue.id} already has a run in progress.`;
    const max = capabilities?.maxAgents ?? 1;
    if (active.length >= max) {
      return `${active.length} ${active.length === 1 ? "run is" : "runs are"} active and the limit is ${max}. The server may refuse this one until a run finishes.`;
    }
    return null;
  }

  function renderConfirm() {
    const issue = view.selected;
    const branch = `agent/${issue.id.toLowerCase()}`;
    const warning = capacityNote(issue);

    // Always in the tree: a live region only speaks when its text changes.
    const error = h("p", { class: "sheet-error", role: "alert" });
    const startLabel = h("span", null, "Start run");
    const startSpinner = h("span", { class: "spinner", "aria-hidden": "true", hidden: true });
    // aria-disabled, not disabled: a disabled button would drop keyboard focus.
    const start = h("button", { class: "btn btn-primary btn-start", type: "button", onclick: startRun }, startSpinner, startLabel);
    const back = h("button", { class: "btn btn-ghost", type: "button", onclick: backToPick }, icon("back"), "Back");
    const title = h("h3", { class: "confirm-title", id: "new-run-issue", tabindex: "-1" }, issue.title);

    const block = h("div", { class: "plan-block" });
    confirmParts = { error, start, startLabel, startSpinner, back, title, block };
    paintWorkflow();

    dom.confirm.replaceChildren(
      h(
        "div",
        { class: "confirm-body" },
        h(
          "div",
          { class: "confirm-issue" },
          h(
            "div",
            { class: "confirm-top" },
            idChip(issue.id),
            statusTag(issue.status),
            priorityTag(issue.priority),
            issue.url
              ? h(
                  "a",
                  { class: "confirm-link", href: issue.url, target: "_blank", rel: "noopener noreferrer" },
                  "Open in Linear",
                  h("span", { class: "sr-only" }, " (new tab)"),
                  icon("external"),
                )
              : null,
          ),
          title,
        ),
        block,
        h(
          "dl",
          { class: "facts" },
          h("dt", null, "Branch"),
          h("dd", null, h("span", { class: "run-branch" }, icon("branch"), branch)),
          h("dt", null, "Usage"),
          h("dd", null, "Counts against your Claude Max plan limits."),
        ),
        warning ? h("p", { class: "confirm-warning" }, icon("alert"), h("span", null, warning)) : null,
      ),
      h("footer", { class: "sheet-foot" }, back, error, start),
    );
  }

  function paintSubmit(message) {
    if (!confirmParts) return;
    const { error, start, startLabel, startSpinner, back, block } = confirmParts;
    const busy = view.submitting;
    // The request already carries the choice, so a change now would mislead.
    for (const select of block.querySelectorAll("select")) select.disabled = busy;
    start.setAttribute("aria-disabled", String(busy));
    back.setAttribute("aria-disabled", String(busy));
    dom.close.setAttribute("aria-disabled", String(busy));
    startSpinner.hidden = !busy;
    startLabel.textContent = busy ? "Starting" : "Start run";
    error.replaceChildren(...errorParts(message ?? ""));
  }

  function errorParts(message) {
    return settingsLinkParts(message, () => {
      if (dom.dialog.open) dom.dialog.close();
    });
  }

  function startFailure(status, body) {
    const message = text(body?.message)?.trim();
    if (!message) return START_ERRORS[body?.error] ?? `The server refused the run (${status}).`;
    const hint = START_HINTS[body?.error];
    // Newer servers already say where to go; the hint would repeat it.
    if (!hint || message.includes("Settings")) return message;
    return `${/[.!?]$/.test(message) ? message : `${message}.`} ${hint}`;
  }

  async function startRun() {
    // Also the double submit guard: a second click lands here and returns.
    if (view.submitting || !view.selected) return;
    const issue = view.selected;
    const payload = { issueId: issue.id };
    const workflow = library.pick(view.workflowId);
    if (workflow) payload.workflowId = workflow.id;
    view.submitting = true;
    paintSubmit(null);

    let failure = null;
    try {
      const res = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(START_TIMEOUT_MS),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        failure = startFailure(res.status, body);
      }
    } catch {
      // The request may have landed before the connection dropped.
      failure = START_NO_ANSWER;
    }

    view.submitting = false;
    if (failure === null) {
      paintSubmit(null);
      if (dom.dialog.open) dom.dialog.close();
      onStarted(issue.id);
      return;
    }
    // The picked workflow may be gone.
    void library.load();
    paintSubmit(failure);
    confirmParts?.start.focus();
  }

  // ---------- steps and dialog ----------

  function showStep(step) {
    view.step = step;
    dom.pick.hidden = step !== "pick";
    dom.confirm.hidden = step !== "confirm";
    dom.sub.textContent = SUB[step];
  }

  function choose(issue) {
    view.selected = issue;
    // Back to the default on every visit: another pick must be made on purpose.
    view.workflowId = null;
    renderConfirm();
    showStep("confirm");
    // Focus the title, not Start: a held Enter must not spend the plan.
    confirmParts.title.focus();
  }

  function backToPick() {
    if (view.submitting) return;
    const id = view.selected?.id;
    showStep("pick");
    const row = rowButtons().find((button) => button.dataset.issueId === id);
    (row ?? (dom.tools.hidden ? dom.close : dom.search)).focus();
  }

  function open() {
    if (dom.dialog.open) return;
    view.selected = null;
    view.workflowId = null;
    void library.load();
    view.issues = [];
    view.error = null;
    view.status = "idle";
    confirmParts = null;
    dom.search.value = "";
    dom.confirm.replaceChildren();
    showStep("pick");
    dom.dialog.showModal();
    loadIssues();
    (dom.tools.hidden ? dom.close : dom.search).focus();
  }

  function requestClose() {
    // The start cannot be cancelled once sent, so the answer is waited for.
    if (view.submitting) return;
    dom.dialog.close();
  }

  dom.button.addEventListener("click", open);
  dom.close.addEventListener("click", requestClose);

  // Esc: native dialogs fire "cancel" first, which is where it can be held.
  dom.dialog.addEventListener("cancel", (event) => {
    if (view.submitting) event.preventDefault();
  });

  dom.dialog.addEventListener("close", () => {
    // Chrome lets a second Esc close a dialog that refused the first. The
    // answer to a start in flight must stay visible, so it opens again.
    if (view.submitting) {
      dom.dialog.showModal();
      confirmParts?.start.focus();
      return;
    }
    stopLoading();
    if (!dom.button.hidden) dom.button.focus();
  });

  // The frame covers the whole dialog box, so a click that lands on the
  // dialog element itself is a click on the backdrop. Both ends of the click
  // are checked so a text selection dragged outside does not close it.
  let pressedBackdrop = false;
  dom.dialog.addEventListener("pointerdown", (event) => {
    pressedBackdrop = event.target === dom.dialog;
  });
  dom.dialog.addEventListener("click", (event) => {
    if (pressedBackdrop && event.target === dom.dialog) requestClose();
    pressedBackdrop = false;
  });

  return {
    setCapabilities(next) {
      capabilities = next;
      dom.button.hidden = !next.canStartRuns;
      // Losing the right while the dialog is open: the server would refuse.
      if (!next.canStartRuns && dom.dialog.open && !view.submitting) dom.dialog.close();
    },
  };
}
