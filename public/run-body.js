// The tabbed body under a run: live activity, plan, checks, changes, report
// and the raw logs. Everything from the server goes through textContent.

import {
  count,
  formatClock,
  formatDuration,
  h,
  icon,
  parseTime,
  plural,
  renderInto,
  settingsLinkParts,
  statusPill,
  text,
  titleCase,
  tokensLine,
  tokensTitle,
} from "/ui.js";

// A new tab (a live phone or browser stream, say) is one entry here plus
// a panel with the id "panel-<key>" in index.html.
export const TABS = [
  { key: "activity", label: "Activity" },
  { key: "plan", label: "Plan" },
  { key: "checks", label: "Checks" },
  { key: "changes", label: "Changes" },
  { key: "live", label: "Live" },
  { key: "report", label: "Report" },
  { key: "logs", label: "Logs" },
];

const EVENTS_TIMEOUT_MS = 4000;
const NOTE_TIMEOUT_MS = 8000;
const NOTE_MAX = 1000;
// The counter only shows when the limit is close enough to matter.
const NOTE_COUNT_FROM = 800;
// Slack in px before a scroll counts as "the user scrolled up".
const STICK_SLACK_PX = 24;

const PHASE_LABEL = {
  setup: "Setup",
  plan: "Plan",
  implement: "Implement",
  review: "Review",
  walkthrough: "Walkthrough",
  report: "Report",
  pr: "Pull request",
};

const CHECK_LABEL = { pass: "Passed", fail: "Failed", human: "Needs a human" };
const CHECK_ICON = { pass: "check", fail: "cross", human: "user" };

const NOTE_ERRORS = {
  empty_note: "Write a note first.",
  forbidden: "This login is not allowed to send notes.",
  bad_issue_id: "The server did not accept this run id.",
};

const ASK_TIMEOUT_MS = 15_000;
const ASK_MAX = 4000;
const ASK_COUNT_FROM = 3500;
// A request longer than this starts clamped in "Your requests".
const ASK_CLAMP_CHARS = 220;
// The page's own queued state lasts 20 s; the sent note outlives it a little.
const ASK_SENT_MS = 30_000;

const ASK_ERRORS = {
  empty_feedback: "Write what should change first.",
  already_running: "This run is already working. Send a note from Activity instead.",
  at_capacity: "All agent slots are busy. Raise the limit in Settings or wait for a run to finish.",
  branch_missing: "The branch of this run is gone, so it cannot continue. Start a new run instead.",
  run_not_found: "The server no longer has this run.",
  forbidden: "This login is not allowed to start runs.",
};

const RUN_STATUS_WORD = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", blocked: "Blocked", stopped: "Stopped" };

const FINISHED = new Set(["done", "failed", "blocked", "stopped"]);

const isActive = (run) => run.status === "running" || run.status === "queued";

// How an attempt ended, worded like the outcome pill in the run header.
function attemptVerdict({ status, outcome }) {
  if (status === "stopped") return { tone: "stopped", label: "Stopped" };
  if (outcome === "ready") return { tone: "done", label: "Ready" };
  if (outcome === "needs_human") return { tone: "blocked", label: "Needs a human" };
  if (status && RUN_STATUS_WORD[status]) return { tone: status, label: RUN_STATUS_WORD[status] };
  return { tone: "pending", label: "Ended" };
}

// "tests/" or "test/" anywhere, or a *.test.ts style file name.
const isTestPath = (path) => /tests?\//.test(path) || /\.test\.[cm]?[jt]sx?$/.test(path) || /_test\.dart$/.test(path);

export function checkTally(checks) {
  const n = { pass: 0, fail: 0, human: 0 };
  for (const check of checks) n[check.result] += 1;
  const parts = [];
  if (n.pass) parts.push(`${n.pass} passed`);
  if (n.fail) parts.push(`${n.fail} failed`);
  if (n.human) parts.push(n.human === 1 ? "1 needs a human" : `${n.human} need a human`);
  return parts.join(", ");
}

export function checkRow(check) {
  return h(
    "li",
    { class: "check-row", dataset: { result: check.result } },
    h("span", { class: "check-icon", title: CHECK_LABEL[check.result] }, icon(CHECK_ICON[check.result])),
    h(
      "div",
      { class: "check-text" },
      h("p", { class: "check-step" }, h("span", { class: "sr-only" }, `${CHECK_LABEL[check.result]}: `), check.step),
      check.evidence ? h("code", { class: "check-evidence" }, check.evidence) : null,
    ),
  );
}

function tabNote({ iconName, title, body, action, tone }) {
  return h(
    "div",
    { class: "tab-note", dataset: { tone: tone ?? "neutral" } },
    iconName ? h("span", { class: "tab-note-icon" }, icon(iconName)) : null,
    h("p", { class: "tab-note-title" }, title),
    body ? h("p", { class: "tab-note-body" }, body) : null,
    action ?? null,
  );
}

// ---------- plan markdown ----------

// Inline marks: `code` and **bold**. Anything else stays literal text.
function inline(source) {
  const nodes = [];
  const pattern = /(`+)(.+?)\1|\*\*(?=\S)(.+?)(?<=\S)\*\*|!?\[([^\]]+)\]\([^)]*\)/g;
  let last = 0;
  for (const match of source.matchAll(pattern)) {
    if (match.index > last) nodes.push(source.slice(last, match.index));
    if (match[2] !== undefined) nodes.push(h("code", { class: "md-code" }, match[2].trim()));
    else if (match[3] !== undefined) nodes.push(h("strong", null, match[3]));
    // Links keep their words only: plan text must not send anyone anywhere.
    else nodes.push(match[4]);
    last = match.index + match[0].length;
  }
  if (last < source.length) nodes.push(source.slice(last));
  return nodes;
}

export function renderMarkdown(source) {
  const out = [];
  let paragraph = [];
  let list = null;
  let fence = null;

  const flushParagraph = () => {
    if (paragraph.length) out.push(h("p", { class: "md-p" }, inline(paragraph.join(" "))));
    paragraph = [];
  };

  for (const raw of source.split(/\r?\n/)) {
    if (fence) {
      if (/^\s*(`{3,}|~{3,})\s*$/.test(raw)) {
        out.push(h("pre", { class: "md-pre" }, h("code", null, fence.join("\n"))));
        fence = null;
      } else fence.push(raw);
      continue;
    }
    if (/^\s*(`{3,}|~{3,})/.test(raw)) {
      flushParagraph();
      list = null;
      fence = [];
      continue;
    }
    const line = raw.trimEnd();
    const heading = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*$/);
    const bullet = line.match(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (!line.trim()) {
      flushParagraph();
      list = null;
    } else if (heading) {
      flushParagraph();
      list = null;
      const level = Math.min(heading[1].length + 2, 6);
      out.push(h(`h${level}`, { class: `md-h md-h${Math.min(heading[1].length, 3)}` }, inline(heading[2])));
    } else if (bullet || ordered) {
      flushParagraph();
      const type = bullet ? "ul" : "ol";
      if (!list || list.type !== type) {
        list = { type, el: h(type, { class: `md-list md-${type}` }) };
        out.push(list.el);
      }
      list.el.append(h("li", null, inline((bullet ?? ordered)[1])));
    } else if (list && /^\s{2,}/.test(raw)) {
      // A wrapped list item continues the last bullet.
      list.el.lastElementChild?.append(" ", ...inline(line.trim()));
    } else if (/^\s*>/.test(line)) {
      flushParagraph();
      list = null;
      out.push(h("blockquote", { class: "md-quote" }, inline(line.replace(/^\s*>+\s?/, ""))));
    } else {
      list = null;
      paragraph.push(line.trim());
    }
  }
  if (fence) out.push(h("pre", { class: "md-pre" }, h("code", null, fence.join("\n"))));
  flushParagraph();
  return out;
}

// ---------- setup ----------

export function setupRunBody({ getRun, onTabShown, announce, onAsked }) {
  const $ = (id) => document.getElementById(id);
  const dom = {
    tabs: $("run-tabs"),
    feed: $("feed"),
    feedJump: $("feed-jump"),
    notes: $("notes"),
    noteInput: $("note-input"),
    noteSend: $("note-send"),
    noteSendLabel: $("note-send-label"),
    noteCount: $("note-count"),
    noteError: $("note-error"),
    reportView: $("report-view"),
    ask: $("ask"),
    askHistory: $("ask-history"),
    askForm: $("ask-form"),
    askTitle: $("ask-title"),
    askHint: $("ask-hint"),
    askQuestion: $("ask-question"),
    askQuestionText: $("ask-question-text"),
    askInput: $("ask-input"),
    askSend: $("ask-send"),
    askSendLabel: $("ask-send-label"),
    askSendIcon: $("ask-send-icon"),
    askSpinner: $("ask-spinner"),
    askCount: $("ask-count"),
    askError: $("ask-error"),
    askSent: $("ask-sent"),
    askSentText: $("ask-sent-text"),
    askFollow: $("ask-follow"),
    panels: Object.fromEntries(TABS.map((tab) => [tab.key, $(`panel-${tab.key}`)])),
  };

  let run = null;
  let ctx = { canStartRuns: false, maxRounds: null };
  let runId = null;
  // The user's tab for this run; null follows what the run needs most.
  let picked = null;
  let shownTab = null;
  let sending = false;
  const drafts = {};
  // Change requests, per run id: the draft, an error, or the attempt a sent
  // request started. One request at a time across runs.
  const asks = {};
  let asking = null;
  // "run:at" keys of the long requests the user opened in full.
  const openAsks = {};
  // "run:round" → open, so a rebuild keeps the rounds the user opened.
  const openRounds = {};

  const feed = {
    next: 0,
    status: "idle",
    busy: false,
    requestId: 0,
    // A finished run's feed does not change, so it is read once after it ends.
    final: false,
    events: [],
    groups: [],
    last: null,
    rootList: null,
    currentPhase: null,
    bubbles: [],
    stick: true,
    placeholder: null,
    // The attempt the events being read belong to; a feedback event opens
    // the next one.
    iteration: 1,
    attempts: 0,
  };

  // ---------- tabs ----------

  const tabButtons = {};
  for (const tab of TABS) {
    const button = h(
      "button",
      {
        class: "tab",
        type: "button",
        role: "tab",
        id: `tab-${tab.key}`,
        "aria-controls": `panel-${tab.key}`,
        "aria-selected": "false",
        tabindex: "-1",
        onclick: () => showTab(tab.key),
      },
      h("span", { class: "tab-label" }, tab.label),
      h("span", { class: "tab-count", hidden: true }),
    );
    tabButtons[tab.key] = button;
    dom.tabs.append(button);
  }

  // Arrow keys move between tabs and open them, as a tablist should.
  dom.tabs.addEventListener("keydown", (event) => {
    const keys = TABS.map((tab) => tab.key);
    const index = keys.indexOf(document.activeElement?.id?.replace(/^tab-/, ""));
    if (index === -1) return;
    let next = null;
    if (event.key === "ArrowRight") next = (index + 1) % keys.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + keys.length) % keys.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = keys.length - 1;
    if (next === null) return;
    event.preventDefault();
    showTab(keys[next], { focus: true });
  });

  function autoTab() {
    if (!run || isActive(run)) return "activity";
    if (run.artifactUrl) return "report";
    if (run.rounds.length) return "checks";
    if (run.status === "done" && (run.files.length || run.commits.length)) return "changes";
    // Runs of the planned pipeline keep a feed; older ones only a raw log.
    return run.round ? "activity" : "logs";
  }

  const activeTab = () => picked ?? autoTab();

  function showTab(key, { focus = false } = {}) {
    if (!dom.panels[key]) return;
    picked = key;
    paintTabs();
    if (focus) tabButtons[key].focus();
  }

  function paintTabs() {
    const active = activeTab();
    for (const tab of TABS) {
      const button = tabButtons[tab.key];
      const selected = tab.key === active;
      if (button.getAttribute("aria-selected") !== String(selected)) {
        button.setAttribute("aria-selected", String(selected));
        button.tabIndex = selected ? 0 : -1;
      }
      dom.panels[tab.key].hidden = !selected;
      const badge = tabCount(tab.key);
      const countEl = button.querySelector(".tab-count");
      countEl.hidden = !badge;
      if (badge) {
        if (countEl.textContent !== badge.text) countEl.textContent = badge.text;
        countEl.dataset.tone = badge.tone;
        countEl.dataset.dot = String(!badge.text);
      }
    }
    paintLiveTimer?.();
    // A hidden scroll box has no height, so pins are redone when it shows.
    if (shownTab !== active) {
      shownTab = active;
      revealTab(tabButtons[active]);
      if (active === "activity") pinFeed();
      onTabShown?.(active);
    }
  }

  // On a phone the strip scrolls sideways; keep the chosen tab in sight
  // without moving the page itself.
  function revealTab(button) {
    const strip = button?.parentElement;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    const left = button.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
    const right = left + button.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left - 12);
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth + 12;
  }

  function tabCount(key) {
    if (!run) return null;
    if (key === "activity") return run.status === "running" ? { tone: "live", text: "" } : null;
    if (key === "checks") {
      const latest = checkRounds()[0];
      // A new attempt starts without a tally: the old one is no news.
      if (!latest || latest.iteration !== run.iteration) return null;
      if (!latest.checks.length) return latest.live ? { tone: "running", text: "" } : null;
      const passed = latest.checks.filter((c) => c.result === "pass").length;
      const tone = latest.live ? "running" : latest.pass ? "done" : "failed";
      return { tone, text: `${passed}/${latest.checks.length}` };
    }
    if (key === "changes") {
      const n = run.files.length || run.commits.length;
      return n ? { tone: "neutral", text: String(n) } : null;
    }
    if (key === "report") return run.artifactUrl ? { tone: "done", text: "" } : null;
    return null;
  }

  // ---------- render ----------

  function render(nextRun, nextCtx) {
    run = nextRun;
    ctx = nextCtx;
    if ((run?.id ?? null) !== runId) switchRun();
    else if (run && run.startedAt !== runStartedAt) {
      // A rerun keeps its id; its feed starts over.
      runStartedAt = run.startedAt;
      resetFeed();
      poll();
    }
    paintTabs();
    paintFeedPlaceholder();
    paintNotes();
    renderPlan();
    renderChecks();
    renderChanges();
    renderReport();
    renderLive();
    renderAsk();
  }

  let runStartedAt = null;

  let pendingTab = null;
  function openTab(id, key) {
    if (!dom.panels[key]) return;
    if (id === runId) showTab(key);
    else pendingTab = { runId: id, key };
  }

  function switchRun() {
    if (runId) {
      drafts[runId] = dom.noteInput.value;
      askFor(runId).draft = dom.askInput.value;
    }
    runId = run?.id ?? null;
    runStartedAt = run?.startedAt ?? null;
    picked = null;
    // A tab asked for before this run's data arrived (an alert's link).
    if (pendingTab && pendingTab.runId === runId) {
      if (dom.panels[pendingTab.key]) picked = pendingTab.key;
      pendingTab = null;
    }
    shownTab = null;
    resetFeed();
    dom.noteInput.value = runId ? (drafts[runId] ?? "") : "";
    dom.noteError.textContent = "";
    paintNoteCount();
    dom.askInput.value = runId ? askFor(runId).draft : "";
    paintAskCount();
    if (runId) poll();
  }

  // ---------- plan ----------

  function renderPlan() {
    const panel = dom.panels.plan;
    const planPhase = run?.phases.find((p) => p.key === "plan");
    renderInto(panel, JSON.stringify([run?.id, run?.plan, planPhase?.status]), () => {
      if (!run) return null;
      if (run.plan) return h("article", { class: "doc" }, renderMarkdown(run.plan));
      if (planPhase && (planPhase.status === "pending" || planPhase.status === "running")) {
        return tabNote({
          iconName: "planner",
          title: planPhase.status === "running" ? "The planner is writing the plan" : "No plan yet",
          body: "It shows here as soon as the plan step finishes.",
        });
      }
      return tabNote({
        iconName: "planner",
        title: "No plan for this run",
        body: planPhase ? "The plan step did not leave one." : "The workflow of this run has no plan step.",
      });
    });
  }

  // ---------- checks ----------

  // Rounds newest first. A round being walked now has no entry in the run
  // file yet, so its checks come from the live feed.
  // Rounds without an attempt number belong to the attempt the run is on.
  function checkRounds() {
    if (!run) return [];
    const rounds = run.rounds.map((r) => ({ ...r, iteration: r.iteration ?? run.iteration, live: false }));
    const walking = run.phases.find((p) => p.key === "walkthrough" && p.status === "running");
    const current = walking?.round ?? run.round;
    if (current && isActive(run) && !rounds.some((r) => r.round === current && r.iteration === run.iteration)) {
      const live = feed.events
        .filter((e) => e.type === "check" && e.iteration === run.iteration && (e.round ?? 1) === current && text(e.step))
        .map((e) => ({ step: e.step, result: CHECK_LABEL[e.result] ? e.result : "human", evidence: text(e.evidence) }));
      if (walking || live.length) {
        rounds.push({ round: current, iteration: run.iteration, pass: null, checks: live, issues: [], live: true });
      }
    }
    return rounds.sort((a, b) => b.iteration - a.iteration || b.round - a.round);
  }

  function roundBlock(round, isLatest) {
    const key = `${run.id}:${round.iteration}:${round.round}`;
    const verdict = roundVerdict(round, isLatest);
    const details = h(
      "details",
      { class: "round", open: (openRounds[key] ?? isLatest) || null, dataset: { tone: verdict.tone } },
      h(
        "summary",
        { class: "round-head", dataset: { focusKey: `round:${round.iteration}:${round.round}` } },
        h("span", { class: "round-chevron" }, icon("chevron")),
        h("span", { class: "round-title" }, `Round ${round.round}`),
        statusPill(verdict.tone, verdict.label),
        h("span", { class: "round-tally" }, checkTally(round.checks) || (round.live ? "First check on its way" : "")),
      ),
      h(
        "div",
        { class: "round-body" },
        round.checks.length
          ? h("ol", { class: "check-list" }, round.checks.map(checkRow))
          : h("p", { class: "muted-note" }, round.live ? "Waiting for the first check." : "No checks were recorded."),
        round.issues.length
          ? h(
              "div",
              { class: "round-issues" },
              h("p", { class: "round-issues-title" }, icon("back"), "Sent back to implement"),
              h("ul", null, round.issues.map((issue) => h("li", null, issue))),
            )
          : null,
      ),
    );
    details.addEventListener("toggle", () => {
      openRounds[key] = details.open;
    });
    return details;
  }

  // Attempts newest first. Each one opens with the request that started it.
  function attemptBlocks(rounds) {
    const blocks = [];
    for (let iteration = run.iteration; iteration >= 1; iteration -= 1) {
      const mine = rounds.filter((r) => r.iteration === iteration);
      const past = run.history.find((a) => a.iteration === iteration);
      const current = iteration === run.iteration;
      if (!current && !past && !mine.length) continue;
      const verdict = current
        ? isActive(run)
          ? { tone: "running", label: "In progress" }
          : attemptVerdict(run)
        : attemptVerdict(past ?? {});
      const request = run.feedback.find((f) => f.iteration === iteration);
      blocks.push(
        h(
          "section",
          { class: "attempt", dataset: { current: String(current) } },
          h(
            "header",
            { class: "attempt-head" },
            h("h3", { class: "attempt-title" }, `Attempt ${iteration}`),
            statusPill(verdict.tone, verdict.label),
            !current && past?.finishedAt ? h("span", { class: "attempt-time" }, `ended ${formatClock(past.finishedAt) ?? ""}`) : null,
          ),
          request ? h("p", { class: "attempt-request" }, h("span", { class: "sr-only" }, "Your request: "), request.text) : null,
          mine.length
            ? h("div", { class: "rounds" }, mine.map((round) => roundBlock(round, round === rounds[0])))
            : h("p", { class: "muted-note" }, current ? "No checks yet in this attempt." : "No checks were kept from this attempt."),
        ),
      );
    }
    return blocks;
  }

  function roundVerdict(round, isLatest) {
    if (round.live) return { tone: "running", label: "Walking now" };
    if (round.pass === true) return { tone: "done", label: "Passed" };
    if (round.pass === false) {
      return !isLatest || isActive(run)
        ? { tone: "failed", label: "Sent back to implement" }
        : { tone: "failed", label: "Did not pass" };
    }
    return { tone: "pending", label: "No verdict" };
  }

  function renderChecks() {
    const panel = dom.panels.checks;
    const rounds = checkRounds();
    const hasWalk = run?.phases.some((p) => p.key === "walkthrough");
    const signature = [run?.id, rounds, hasWalk, run?.status, run?.iteration, run?.history, run?.feedback, run?.outcome];
    renderInto(panel, JSON.stringify(signature), () => {
      if (!run) return null;
      if (run.iteration > 1) return h("div", { class: "attempts" }, attemptBlocks(rounds));
      if (!rounds.length) {
        return tabNote({
          iconName: "walker",
          title: hasWalk ? "No checks yet" : "No walkthrough for this run",
          body: hasWalk
            ? "The walkthrough tries the plan's acceptance steps on the running change. Results land here."
            : "The workflow of this run has no walkthrough step, so nobody tried it on the running app.",
        });
      }
      return h(
        "div",
        { class: "rounds" },
        rounds.map((round, index) => roundBlock(round, index === 0)),
      );
    });
  }

  // ---------- changes ----------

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

  function sumFiles(files) {
    return files.reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), { added: 0, removed: 0 });
  }

  function renderChanges() {
    const panel = dom.panels.changes;
    renderInto(panel, JSON.stringify([run?.id, run?.files, run?.commits, run?.status]), () => {
      if (!run) return null;
      if (!run.files.length && !run.commits.length) {
        return tabNote({
          iconName: "commit",
          title: isActive(run) ? "No changes yet" : "This run made no changes",
          body: isActive(run) ? "Files and commits show here as the code writer works." : null,
        });
      }
      const tests = run.files.filter((f) => isTestPath(f.path));
      const code = run.files.filter((f) => !isTestPath(f.path));
      const all = sumFiles(run.files);
      const codeSum = sumFiles(code);
      const testSum = sumFiles(tests);
      return [
        run.files.length
          ? h(
              "div",
              { class: "change-totals" },
              h("p", { class: "change-total" }, `${plural(run.files.length, "file")} changed`, diffNumbers(all.added, all.removed)),
              h(
                "p",
                { class: "change-split" },
                h("span", { class: "change-part" }, h("span", { class: "change-kind" }, "Code"), plural(code.length, "file"), diffNumbers(codeSum.added, codeSum.removed)),
                h(
                  "span",
                  { class: "change-part" },
                  h("span", { class: "change-kind", dataset: { kind: "test" } }, "Tests"),
                  plural(tests.length, "file"),
                  diffNumbers(testSum.added, testSum.removed),
                ),
              ),
            )
          : h("p", { class: "muted-note" }, "This run did not record its file list."),
        run.files.length
          ? h(
              "ul",
              { class: "files", "aria-label": "Changed files" },
              [...code, ...tests].map((file) => {
                const slash = file.path.lastIndexOf("/");
                return h(
                  "li",
                  { class: "file" },
                  diffBar(file.added, file.removed),
                  h(
                    "span",
                    { class: "file-path", title: file.path },
                    slash >= 0 ? h("span", { class: "file-dir" }, file.path.slice(0, slash + 1)) : null,
                    h("span", { class: "file-name" }, file.path.slice(slash + 1)),
                  ),
                  isTestPath(file.path) ? h("span", { class: "file-tag" }, "test") : null,
                  diffNumbers(file.added, file.removed),
                );
              }),
            )
          : null,
        run.commits.length
          ? h(
              "section",
              { class: "commit-block" },
              h("h3", { class: "tab-heading" }, plural(run.commits.length, "commit")),
              h(
                "ul",
                { class: "commits" },
                run.commits.map((commit) =>
                  h(
                    "li",
                    { class: "commit" },
                    h("span", { class: "commit-sha" }, commit.sha.slice(0, 7)),
                    h("span", { class: "commit-subject" }, commit.subject),
                  ),
                ),
              ),
            )
          : null,
      ];
    });
  }

  // ---------- report ----------

  function renderReport() {
    const panel = dom.reportView;
    const reportPhase = run?.phases.find((p) => p.key === "report");
    // Only the url decides a rebuild: anything else would reload the frame.
    const signature = JSON.stringify(run?.artifactUrl ? [run.id, run.artifactUrl] : [run?.id, reportPhase?.status, run?.status]);
    panel.dataset.frame = String(Boolean(run?.artifactUrl));
    renderInto(panel, signature, () => {
      if (!run) return null;
      if (!run.artifactUrl) {
        const coming = isActive(run) && reportPhase && reportPhase.status !== "skipped";
        return tabNote({
          iconName: "report",
          title: coming ? "No report yet" : "This run did not publish a report",
          body: coming
            ? "The report page with screenshots is written after the walkthrough passes."
            : reportPhase
              ? null
              : "The workflow of this run has no report step.",
        });
      }
      return [
        h(
          "div",
          { class: "report-bar" },
          h("p", { class: "report-title" }, icon("report"), "Report page"),
          h(
            "a",
            { class: "report-open", href: run.artifactUrl, target: "_blank", rel: "noopener noreferrer", dataset: { focusKey: "report-open" } },
            "Open in new tab",
            h("span", { class: "sr-only" }, " (new tab)"),
            icon("external"),
          ),
        ),
        // An empty sandbox: the page an agent wrote gets no scripts, forms
        // or same origin access to this dashboard.
        h("iframe", {
          class: "report-frame",
          src: run.artifactUrl,
          sandbox: "",
          title: `${run.id} report`,
          referrerpolicy: "no-referrer",
          loading: "lazy",
        }),
      ];
    });
  }

  // ---------- live phone and walkthrough video ----------

  const LIVE_EVERY_MS = 2000;
  // App scopes get the agent phone, web scopes a browser, full stack both.
  const usesPhone = (r) => ["app", "web", "full stack"].includes(r?.scope) && r.phases.some((p) => p.key === "walkthrough");
  let liveImg = null;
  let liveStamp = null;
  let liveTimer = null;

  function liveMode() {
    if (!run) return "none";
    if (run.videoUrl || run.webVideoUrl) return "video";
    if (isActive(run) && usesPhone(run)) return "live";
    return usesPhone(run) ? "ended" : "nophone";
  }

  function renderLive() {
    const panel = dom.panels.live;
    const mode = liveMode();
    renderInto(panel, JSON.stringify([run?.id, mode, run?.videoUrl, run?.webVideoUrl]), () => {
      liveImg = null;
      liveStamp = null;
      if (mode === "video") {
        const film = (src, label, wide) =>
          src
            ? [
                h("p", { class: "live-caption" }, icon("report"), label),
                h("video", { class: wide ? "live-video live-video-wide" : "live-video", src, controls: true, playsinline: true, preload: "metadata" }),
              ]
            : [];
        return h(
          "div",
          { class: "live-wrap" },
          ...film(run.videoUrl, "App walkthrough, with a voice over of what the agent did", false),
          ...film(run.webVideoUrl, "Web walkthrough, with a voice over of what the agent did", true),
        );
      }
      if (mode === "live") {
        liveImg = h("img", { class: "live-screen", alt: `What the agent sees for ${run.id}`, hidden: true });
        liveStamp = h("p", { class: "live-stamp", "aria-live": "off" }, "Waiting for the agent's screen");
        return h("div", { class: "live-wrap" }, h("div", { class: "live-phone" }, liveImg), liveStamp);
      }
      if (mode === "nophone") {
        return tabNote({
          iconName: "report",
          title: "Nothing to watch in this run",
          body: "There is no phone or browser: the workflow has no walkthrough step, or the change is backend only.",
        });
      }
      if (mode === "ended") {
        return tabNote({
          iconName: "report",
          title: "No video for this run",
          body: "The walkthrough recorded nothing, or this run started before the agent phone existed.",
        });
      }
      return null;
    });
    paintLiveTimer();
  }

  // Polls only while the Live tab shows a running phone, and swaps in a new
  // frame after it loaded so the picture never flashes empty.
  function paintLiveTimer() {
    const want = liveMode() === "live" && activeTab() === "live" && !document.hidden;
    if (want && !liveTimer) {
      refreshLive();
      liveTimer = setInterval(refreshLive, LIVE_EVERY_MS);
    } else if (!want && liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
  }
  document.addEventListener("visibilitychange", paintLiveTimer);

  async function refreshLive() {
    const img = liveImg;
    const stamp = liveStamp;
    if (!img || !run) return;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(run.id)}/live.png`, { cache: "no-store" });
      if (img !== liveImg) return;
      if (!res.ok) {
        stamp.textContent = "Waiting for the agent's screen. It starts when the walkthrough builds the app or opens the browser.";
        return;
      }
      const at = Date.parse(res.headers.get("x-frame-at") ?? "");
      const url = URL.createObjectURL(await res.blob());
      const next = new Image();
      next.onload = () => {
        if (img !== liveImg) return URL.revokeObjectURL(url);
        const old = img.src;
        img.src = url;
        img.hidden = false;
        // The browser is landscape: drop the phone frame for it.
        img.parentElement?.classList.toggle("is-browser", next.naturalWidth > next.naturalHeight);
        if (old.startsWith("blob:")) URL.revokeObjectURL(old);
      };
      next.src = url;
      const age = Number.isFinite(at) ? Math.max(0, Math.round((Date.now() - at) / 1000)) : null;
      stamp.textContent = age === null ? "" : age < 5 ? "Live" : `Last frame ${age} s ago`;
    } catch {
      if (stamp === liveStamp) stamp.textContent = "No answer from the dashboard server";
    }
  }

  // ---------- request changes ----------

  function askFor(id) {
    asks[id] ??= { draft: "", error: null, sent: null };
    return asks[id];
  }

  function canAsk() {
    return Boolean(run && ctx.canStartRuns && FINISHED.has(run.status));
  }

  function renderAsk() {
    const ask = run ? askFor(run.id) : null;
    // A sent request shows its note until the attempt it started ends, or
    // until the server plainly never picked it up.
    if (ask?.sent && FINISHED.has(run.status) && (run.iteration >= ask.sent.iteration || Date.now() - ask.sent.at > ASK_SENT_MS)) {
      ask.sent = null;
    }
    const open = canAsk();
    const showSent = Boolean(ask?.sent);
    dom.ask.hidden = !run || !(open || showSent || run.feedback.length);
    if (dom.ask.hidden) return;

    renderAskHistory();

    dom.askForm.hidden = !open;
    const blocked = run.status === "blocked";
    const title = blocked ? "Answer and continue" : "Request changes";
    if (dom.askTitle.textContent !== title) dom.askTitle.textContent = title;
    const hint = blocked
      ? "The agent stopped because it needed a decision. Answer it here and the run continues on the same branch."
      : "The agents plan your changes, write them on the same branch, review and walk them, then publish a new report.";
    if (dom.askHint.textContent !== hint) dom.askHint.textContent = hint;
    const question = blocked ? text(run.error) : null;
    dom.askQuestion.hidden = !question;
    if (question && dom.askQuestionText.textContent !== question) dom.askQuestionText.textContent = question;
    const placeholder = blocked
      ? "Your answer. Add anything else the agents should know."
      : "What should change? Be specific: what you saw, what you expected.";
    if (dom.askInput.placeholder !== placeholder) dom.askInput.placeholder = placeholder;

    const busy = asking === run.id;
    dom.askInput.readOnly = busy;
    dom.askSend.setAttribute("aria-disabled", String(busy || Boolean(asking)));
    dom.askSpinner.hidden = !busy;
    dom.askSendIcon.hidden = busy;
    const label = busy ? "Sending" : "Send to agents";
    if (dom.askSendLabel.textContent !== label) dom.askSendLabel.textContent = label;
    const error = ask.error ?? "";
    if (dom.askError.dataset.message !== error) {
      dom.askError.dataset.message = error;
      dom.askError.replaceChildren(...settingsLinkParts(error));
    }

    dom.askSent.hidden = !showSent;
    const sentText = showSent ? `Sent. Attempt ${ask.sent.iteration} starts now.` : "";
    if (dom.askSentText.textContent !== sentText) dom.askSentText.textContent = sentText;
  }

  function renderAskHistory() {
    const requests = [...run.feedback].sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    renderInto(dom.askHistory, JSON.stringify([run.id, requests, openAsks]), () => {
      if (!requests.length) return null;
      return [
        h("h3", { class: "ask-history-title" }, "Your requests"),
        h(
          "ol",
          { class: "ask-list" },
          requests.map((request, index) => {
            const key = `${run.id}:${request.at ?? index}`;
            const long = request.text.length > ASK_CLAMP_CHARS || request.text.split("\n").length > 3;
            const expanded = Boolean(openAsks[key]);
            const id = `ask-text-${index}`;
            const clock = formatClock(request.at);
            return h(
              "li",
              { class: "ask-item" },
              h(
                "p",
                { class: "ask-item-meta" },
                request.iteration ? h("span", { class: "ask-item-attempt" }, `Attempt ${request.iteration}`) : null,
                clock ? h("time", { datetime: request.at }, clock) : null,
              ),
              h("p", { class: "ask-item-text", id, dataset: { clamped: String(long && !expanded) } }, request.text),
              long
                ? h(
                    "button",
                    {
                      class: "link-button ask-item-more",
                      type: "button",
                      "aria-expanded": String(expanded),
                      "aria-controls": id,
                      dataset: { focusKey: `ask-more:${key}` },
                      onclick: () => {
                        openAsks[key] = !expanded;
                        renderAskHistory();
                      },
                    },
                    expanded ? "Show less" : "Show all",
                  )
                : null,
            );
          }),
        ),
      ];
    });
  }

  function paintAskCount() {
    const length = dom.askInput.value.length;
    dom.askCount.textContent = length >= ASK_COUNT_FROM ? `${length}/${ASK_MAX}` : "";
    dom.askCount.dataset.full = String(length >= ASK_MAX);
  }

  // From the run header: the Report tab, scrolled to the box, cursor in it.
  function openAsk() {
    if (!canAsk()) return;
    showTab("report");
    requestAnimationFrame(() => {
      dom.askForm.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      dom.askInput.focus({ preventScroll: true });
    });
  }

  dom.askInput.addEventListener("input", () => {
    paintAskCount();
    if (!runId) return;
    const ask = askFor(runId);
    ask.draft = dom.askInput.value;
    if (ask.error) {
      ask.error = null;
      renderAsk();
    }
  });

  dom.askInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      dom.askForm.requestSubmit();
    }
  });

  dom.askFollow.addEventListener("click", () => showTab("activity", { focus: true }));

  dom.askForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (asking || !runId || !canAsk()) return;
    const target = runId;
    const ask = askFor(target);
    const value = dom.askInput.value.trim();
    if (!value) {
      ask.error = ASK_ERRORS.empty_feedback;
      renderAsk();
      dom.askInput.focus();
      return;
    }
    asking = target;
    ask.error = null;
    renderAsk();

    let error = null;
    let iteration = null;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(target)}/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: value }),
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      });
      const answer = await res.json().catch(() => null);
      if (res.ok) iteration = count(answer?.iteration) || (getRun()?.id === target ? getRun().iteration + 1 : 2);
      else {
        const code = text(answer?.error);
        const message = text(answer?.message);
        // The capacity message names Settings; the others read better as ours.
        error =
          (code === "at_capacity" && message?.includes("Settings") ? message : ASK_ERRORS[code]) ??
          message ??
          `The server refused the request (${res.status}).`;
      }
    } catch {
      error = "No answer from the dashboard server. Check the run before sending again.";
    }
    asking = null;
    if (error) ask.error = error;
    else {
      ask.sent = { iteration, at: Date.now() };
      ask.draft = "";
      if (target === runId) {
        dom.askInput.value = "";
        paintAskCount();
      }
      announce?.(`Sent. Attempt ${iteration} of ${target} starts now.`);
    }
    renderAsk();
    if (error) {
      if (target === runId) dom.askInput.focus();
      return;
    }
    onAsked?.(target, iteration, value);
    // The form hides once the run is queued; keep focus on the page.
    if (target === runId && !dom.askSent.hidden) dom.askFollow.focus();
  });

  // ---------- activity feed ----------

  function phaseLabel(key) {
    return run?.phases.find((p) => p.key === key)?.label ?? PHASE_LABEL[key] ?? titleCase(key ?? "Run");
  }

  function resetFeed() {
    feed.requestId += 1;
    feed.busy = false;
    feed.next = 0;
    feed.status = runId ? "loading" : "idle";
    feed.final = false;
    feed.events = [];
    feed.groups = [];
    feed.last = null;
    feed.rootList = null;
    feed.currentPhase = null;
    feed.bubbles = [];
    feed.stick = true;
    feed.placeholder = null;
    feed.iteration = 1;
    feed.attempts = 0;
    dom.feed.replaceChildren();
    dom.feedJump.hidden = true;
  }

  async function poll() {
    const target = runId;
    const current = getRun();
    if (!target || feed.busy || current?.id !== target) return;
    // A finished feed is read once, unless the run came back to life.
    if (feed.final) {
      if (!isActive(current)) return;
      feed.final = false;
    }
    const finished = !isActive(current);
    feed.busy = true;
    const requestId = (feed.requestId += 1);
    let answer = null;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(target)}/events?after=${feed.next}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(EVENTS_TIMEOUT_MS),
      });
      if (res.ok) answer = await res.json();
    } catch {
      answer = null;
    }
    // A run switch reset the feed meanwhile: this answer belongs to another.
    if (requestId !== feed.requestId || target !== runId) return;
    feed.busy = false;
    if (!answer || !Array.isArray(answer.events) || !Number.isInteger(answer.next)) {
      if (feed.status === "loading") feed.status = "error";
      paintFeedPlaceholder();
      return;
    }
    if (answer.reset) {
      // A rerun replaced the feed: start over from the first line.
      resetFeed();
      poll();
      return;
    }
    feed.next = answer.next;
    feed.status = "ok";
    if (finished) feed.final = true;
    appendEvents(answer.events);
  }

  function appendEvents(events) {
    let added = 0;
    for (const event of events) {
      if (!event || typeof event !== "object" || typeof event.type !== "string") continue;
      if (event.type === "feedback") feed.iteration = count(event.iteration) || feed.iteration + 1;
      const stamped = { ...event, iteration: feed.iteration };
      feed.events.push(stamped);
      if (addEvent(stamped)) added += 1;
    }
    paintFeedPlaceholder();
    if (added) {
      if (feed.stick) pinFeed();
      else dom.feedJump.hidden = false;
    }
    // Checks in the feed fill the Checks tab while a round is walked.
    if (events.some((e) => e?.type === "check")) {
      paintTabs();
      renderChecks();
    }
  }

  function groupFor(phase, round, at) {
    const key = `${feed.iteration}:${phase}:${round}`;
    if (feed.last?.key === key) return feed.last;
    const tokens = h("span", { class: "feed-group-tokens" });
    const list = h("ol", { class: "feed-items" });
    const clock = formatClock(at);
    const el = h(
      "section",
      { class: "feed-group", dataset: { phase, round: String(round) } },
      h(
        "header",
        { class: "feed-group-head" },
        h("span", { class: "feed-group-icon" }, icon(phase)),
        h("h3", { class: "feed-group-title" }, phaseLabel(phase)),
        round > 1 ? h("span", { class: "round-chip" }, `round ${round}`) : null,
        tokens,
        clock ? h("time", { class: "feed-group-time", datetime: at }, clock) : null,
      ),
      list,
    );
    const group = { key, phase, round, iteration: feed.iteration, el, list, tokens, startedAt: parseTime(at) };
    dom.feed.append(el);
    feed.groups.push(group);
    feed.last = group;
    return group;
  }

  // Notes have no phase: they go with whatever the run is on.
  function currentList() {
    if (feed.last) return feed.last.list;
    if (!feed.rootList) {
      feed.rootList = h("ol", { class: "feed-items feed-root" });
      dom.feed.append(feed.rootList);
    }
    return feed.rootList;
  }

  function addEvent(event) {
    const round = Number.isInteger(event.round) && event.round > 0 ? event.round : 1;
    const phase = text(event.phase);
    switch (event.type) {
      case "phase": {
        if (!phase) return false;
        const group = groupFor(phase, round, event.at);
        if (event.status === "running") {
          feed.currentPhase = phase;
          group.startedAt ??= parseTime(event.at);
        } else {
          const end = parseTime(event.at);
          const took =
            group.startedAt !== null && end !== null && end > group.startedAt ? ` in ${formatDuration(end - group.startedAt)}` : "";
          const label =
            event.status === "done" ? `Done${took}` : event.status === "failed" ? `Failed${took}` : titleCase(String(event.status ?? ""));
          group.list.append(
            h(
              "li",
              { class: "feed-status", dataset: { status: event.status } },
              icon(event.status === "done" ? "check" : event.status === "failed" ? "cross" : "minus"),
              label,
            ),
          );
        }
        if (text(event.note)) group.list.append(h("li", { class: "feed-text" }, h("p", null, event.note)));
        return true;
      }
      case "tool": {
        const group = groupFor(phase ?? feed.currentPhase ?? "run", round, event.at);
        const name = text(event.name) ?? "Tool";
        const args = typeof event.args === "string" ? event.args : event.args == null ? "" : JSON.stringify(event.args);
        const parts = [h("span", { class: "tool-name" }, name), args ? h("span", { class: "tool-args" }, args) : null];
        const row = args
          ? h("button", { class: "tool-row", type: "button", "aria-expanded": "false", title: formatClock(event.at) }, parts)
          : h("div", { class: "tool-row" }, parts);
        if (args) {
          row.addEventListener("click", () => {
            row.setAttribute("aria-expanded", String(row.getAttribute("aria-expanded") !== "true"));
          });
        }
        group.list.append(h("li", { class: "feed-tool" }, row));
        return true;
      }
      case "text": {
        if (!text(event.text)) return false;
        const group = groupFor(phase ?? feed.currentPhase ?? "run", round, event.at);
        group.list.append(h("li", { class: "feed-text" }, h("p", null, event.text)));
        return true;
      }
      case "usage": {
        if (!phase) return false;
        const group = groupFor(phase, round, event.at);
        const tokens = { input: event.input ?? 0, output: event.output ?? 0, cacheRead: event.cacheRead ?? 0 };
        group.tokens.textContent = tokensLine(tokens) ?? "";
        group.tokens.title = tokensTitle(tokens) ?? "";
        return false;
      }
      case "check": {
        if (!text(event.step)) return false;
        const group = groupFor(phase ?? "walkthrough", round, event.at);
        const result = CHECK_LABEL[event.result] ? event.result : "human";
        group.list.append(checkRow({ step: event.step, result, evidence: text(event.evidence) }));
        return true;
      }
      case "note":
        return addNote(event);
      case "feedback":
        return addAttempt(event);
      default:
        return false;
    }
  }

  function attemptRule(iteration, at) {
    const clock = formatClock(at);
    return h(
      "div",
      { class: "attempt-rule" },
      h("span", { class: "attempt-rule-label" }, `Attempt ${iteration}`),
      clock ? h("time", { class: "attempt-rule-time", datetime: at }, clock) : null,
    );
  }

  // A change request closes one attempt and opens the next: a rule across
  // the feed, then your words, then the new attempt's steps.
  function addAttempt(event) {
    if (!feed.attempts) {
      // The first request also names the attempt that came before it.
      const first = h("div", { class: "feed-attempt", dataset: { iteration: "1" } }, attemptRule(1, feed.events[0]?.at));
      dom.feed.prepend(first);
    }
    feed.attempts += 1;
    const value = text(event.text);
    dom.feed.append(
      h(
        "section",
        { class: "feed-attempt", dataset: { iteration: String(feed.iteration) } },
        attemptRule(feed.iteration, event.at),
        value
          ? h(
              "div",
              { class: "ask-bubble" },
              h("span", { class: "ask-bubble-who" }, icon("ask"), "You asked for changes"),
              h("p", { class: "ask-bubble-text" }, value),
            )
          : null,
      ),
    );
    // What follows belongs to the new attempt, never to the last group.
    feed.last = null;
    feed.rootList = null;
    feed.currentPhase = null;
    return true;
  }

  function noteBubble(value) {
    const status = h("span", { class: "note-status" });
    const el = h("li", { class: "note" }, h("span", { class: "note-who" }, icon("user"), "You"), h("p", { class: "note-text" }, value), status);
    const bubble = { el, status, text: value, pending: false, delivered: false };
    feed.bubbles.push(bubble);
    return bubble;
  }

  function setBubble(bubble, stateName, label) {
    bubble.el.dataset.state = stateName;
    bubble.status.textContent = label;
  }

  function addNote(event) {
    const value = text(event.text);
    if (!value) return false;
    if (event.delivered) {
      const bubble = feed.bubbles.find((b) => !b.delivered && b.text === value);
      const target = feed.currentPhase ? phaseLabel(feed.currentPhase) : "the next step";
      if (bubble) {
        bubble.delivered = true;
        bubble.pending = false;
        setBubble(bubble, "delivered", `Delivered to ${target}`);
        return false;
      }
      const fresh = noteBubble(value);
      fresh.delivered = true;
      setBubble(fresh, "delivered", `Delivered to ${target}`);
      currentList().append(fresh.el);
      return true;
    }
    // The server's copy of a note sent from this page: adopt the bubble.
    const mine = feed.bubbles.find((b) => b.pending && b.text === value);
    if (mine) {
      mine.pending = false;
      setBubble(mine, "sent", "Sent");
      return false;
    }
    const bubble = noteBubble(value);
    setBubble(bubble, "sent", "Sent");
    currentList().append(bubble.el);
    return true;
  }

  function paintFeedPlaceholder() {
    let note = null;
    let signature = null;
    if (run && !feed.groups.length && !feed.rootList && !feed.attempts) {
      signature = `${feed.status}:${isActive(run)}`;
      if (feed.placeholder?.signature === signature) return;
      if (feed.status === "loading") note = tabNote({ title: "Loading activity" });
      else if (feed.status === "error") {
        note = tabNote({ iconName: "alert", tone: "failed", title: "Could not load the activity", body: "Trying again in a moment." });
      } else if (isActive(run)) {
        note = tabNote({ iconName: "clock", title: "Waiting for the first step", body: "Tool calls, agent notes and checks stream in here as the run works." });
      } else {
        note = tabNote({
          iconName: "runs",
          title: "No activity feed for this run",
          body: "Runs from before the planned pipeline only kept the raw agent log.",
          action: h("button", { class: "btn btn-ghost", type: "button", onclick: () => showTab("logs", { focus: true }) }, "Open Logs"),
        });
      }
    }
    if (feed.placeholder?.signature === signature) return;
    feed.placeholder?.el.remove();
    feed.placeholder = note ? { el: note, signature } : null;
    if (note) dom.feed.append(note);
  }

  function pinFeed() {
    if (feed.stick) dom.feed.scrollTop = dom.feed.scrollHeight;
  }

  dom.feed.addEventListener("scroll", () => {
    const { scrollHeight, scrollTop, clientHeight } = dom.feed;
    feed.stick = scrollHeight - scrollTop - clientHeight < STICK_SLACK_PX;
    if (feed.stick) dom.feedJump.hidden = true;
  });

  dom.feedJump.addEventListener("click", () => {
    feed.stick = true;
    dom.feedJump.hidden = true;
    pinFeed();
    dom.feed.focus({ preventScroll: true });
  });

  // Opens the feed at a phase's latest group; false when there is none.
  function revealPhase(key, round) {
    const groups = feed.groups.filter((g) => g.phase === key);
    const group = groups.findLast((g) => g.round === round) ?? groups.at(-1);
    if (!group) return false;
    showTab("activity");
    dom.feed.scrollTop = Math.max(0, group.el.offsetTop - 8);
    const { scrollHeight, scrollTop, clientHeight } = dom.feed;
    feed.stick = scrollHeight - scrollTop - clientHeight < STICK_SLACK_PX;
    group.el.classList.remove("is-target");
    // Restarts the highlight even when the same group is picked twice.
    void group.el.offsetWidth;
    group.el.classList.add("is-target");
    return true;
  }

  // ---------- notes ----------

  function canNote() {
    return Boolean(run && ctx.canStartRuns && isActive(run));
  }

  function paintNotes() {
    dom.notes.hidden = !canNote();
    dom.noteSend.setAttribute("aria-disabled", String(sending));
    dom.noteInput.readOnly = sending;
    const label = sending ? "Sending" : "Send";
    if (dom.noteSendLabel.textContent !== label) dom.noteSendLabel.textContent = label;
  }

  function paintNoteCount() {
    const length = dom.noteInput.value.length;
    dom.noteCount.textContent = length >= NOTE_COUNT_FROM ? `${length}/${NOTE_MAX}` : "";
  }

  dom.noteInput.addEventListener("input", () => {
    paintNoteCount();
    if (dom.noteError.textContent) dom.noteError.textContent = "";
    if (runId) drafts[runId] = dom.noteInput.value;
  });

  dom.noteInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      dom.notes.requestSubmit();
    }
  });

  dom.notes.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (sending || !runId || !canNote()) return;
    const value = dom.noteInput.value.trim();
    if (!value) {
      dom.noteError.textContent = NOTE_ERRORS.empty_note;
      dom.noteInput.focus();
      return;
    }
    const target = runId;
    sending = true;
    paintNotes();
    // Shown at once; the server's event adopts it when it arrives.
    const bubble = noteBubble(value);
    bubble.pending = true;
    setBubble(bubble, "sending", "Sending");
    currentList().append(bubble.el);
    paintFeedPlaceholder();
    feed.stick = true;
    pinFeed();

    let error = null;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(target)}/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: value }),
        signal: AbortSignal.timeout(NOTE_TIMEOUT_MS),
      });
      const answer = await res.json().catch(() => null);
      if (!res.ok) {
        error = NOTE_ERRORS[text(answer?.error)] ?? text(answer?.message) ?? `The server refused the note (${res.status}).`;
      }
    } catch {
      error = "No answer from the dashboard server. The note may not have arrived.";
    }
    sending = false;
    if (target !== runId) {
      // switchRun saved the text as a draft; a sent note must not come back.
      if (!error && drafts[target]?.trim() === value) drafts[target] = "";
      paintNotes();
      return;
    }
    if (error) {
      bubble.el.remove();
      feed.bubbles = feed.bubbles.filter((b) => b !== bubble);
      paintFeedPlaceholder();
      dom.noteError.textContent = error;
    } else {
      if (bubble.el.dataset.state === "sending") setBubble(bubble, "sent", "Sent");
      dom.noteInput.value = "";
      drafts[target] = "";
      paintNoteCount();
      announce?.("Note sent. It reaches the next step that starts.");
    }
    paintNotes();
    dom.noteInput.focus();
  });

  return { render, poll, showTab, openTab, revealPhase, openAsk };
}
