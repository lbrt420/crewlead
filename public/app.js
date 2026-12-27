// Agent department dashboard. Plain ES module, no build step, no deps.
// All run and log text goes through textContent: logs quote code and issue
// text, so nothing from the server is ever parsed as HTML.

import { setupChat } from "./chat.js";
import { setupNewRun } from "/new-run.js";
import { checkTally, setupRunBody } from "/run-body.js";
import { setupRunners } from "/runners.js";
import { library, setupWorkflows } from "/workflows.js";
import { setupSettings } from "/settings.js";
import { setupAlerts } from "/alerts.js";
import { setupAutoHideHeader } from "/chrome.js";
import { setupPairing } from "/pairing.js";
import { rebuild } from "/diff.js";
import { setupHeldFiles } from "/held-files.js";
import { checkLine, normalizeCheck, setupCheckFindings } from "/check-findings.js";
import { checkers, setupCheckerSettings } from "/checker.js";
import {
  ICONS,
  count,
  formatRelative,
  h,
  icon,
  idChip,
  modelBadge,
  paintTime,
  parseTime,
  formatDuration,
  phoneWaitText,
  plural,
  renderInto,
  safeUrl,
  statusDot,
  statusPill,
  text,
  timeLabel,
  titleCase,
  tokensLine,
  tokensTitle,
} from "/ui.js";

const RUNS_POLL_MS = 3000;
const RUNNERS_POLL_MS = 5000;
const LOG_POLL_MS = 2000;
const REQUEST_TIMEOUT_MS = 2500;
// A push plus opening the PR takes 10 to 20 s, longer behind another one.
const PR_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 8000;
// Another device may flip the setting, so it is read again now and then.
const SETTINGS_POLL_MS = 30_000;
// A failed auto PR only leaves its message on the phase, so the refusal for
// CI and build files is recognised by how pr.mts words it.
const SENSITIVE_SUMMARY = /^The branch changes files that run in CI or build tooling/;
// How long a just started run may take to show up in /api/runs before the
// selection stops waiting for it.
const STARTED_RUN_WAIT_MS = 20_000;
// Slack in px before a scroll counts as "the user scrolled up".
const STICK_SLACK_PX = 24;
const agentCommand = () => `npm run agent -- ${state.project?.issuePrefix ?? "ABC"}-123`;
const SERVER_COMMAND = "npm start";
const VIEWS = ["chat", "orchestration", "agents", "runs", "runners", "settings", "workflows"];

const RUN_STATUS_LABEL = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  failed: "Failed",
  blocked: "Blocked",
  stopped: "Stopped",
};

const SCOPE_LABEL = {
  backend: "Backend",
  app: "App",
  web: "Web",
  "full stack": "Full stack",
  unknown: "Scope unclear",
};

const STOP_ERRORS = {
  not_running: "This run is not running any more.",
  forbidden: "This login is not allowed to stop runs.",
  run_not_found: "The server no longer has this run.",
};

const PHASE_STATUS_LABEL = {
  pending: "Pending",
  running: "Running",
  done: "Done",
  failed: "Failed",
  skipped: "Skipped",
};

// Shown when the host has not written a summary for the phase yet.
const PHASE_FALLBACK = {
  setup: "Create the sandbox and install dependencies",
  plan: "Read the issue and write the plan",
  implement: "Write the change with tests",
  review: "Review the diff against the issue",
  walkthrough: "Walk the acceptance checks on the running change",
  pr: "Open the pull request",
  check: "A model from another provider reads the finished change",
  report: "Publish the report page with screenshots",
};


const $ = (id) => document.getElementById(id);

const dom = {
  live: $("live"),
  liveLabel: $("live-label"),
  updated: $("updated"),
  orchestration: $("view-orchestration"),
  pipelineBody: $("pipeline-body"),
  flow: $("flow"),
  activityList: $("activity-list"),
  outputSource: $("output-source"),
  logAgents: $("log-agents"),
  terminal: $("terminal"),
  jump: $("jump"),
  agentsList: $("agents-list"),
  runsList: $("runs-list"),
  countAgents: $("count-agents"),
  countRuns: $("count-runs"),
  announcer: $("announcer"),
  main: $("main"),
};

const state = {
  runs: null, // null until the first answer
  online: false,
  failedOnce: false,
  lastOkAt: null,
  view: "orchestration",
  selectedRunId: null,
  // Until the user picks a run, selection follows the newest active one.
  userPickedRun: false,
  // null follows the run's active phase; a key pins the user's choice.
  pinnedPhaseKey: null,
  log: { key: null, status: "idle", text: "" },
  stickToBottom: true,
  // Name, issue prefix, base branch and review bot, from /api/capabilities.
  project: null,
  // A run started from this page that /api/runs has not listed yet.
  startedRun: null,
  canStartRuns: false,
  // null until the server answered; mirrored from the Settings page.
  autoPr: null,
  // Per run id: where its "Push and open PR" action stands.
  prActions: {},
  // PR links from this page that /api/runs does not carry (yet).
  openedPrs: {},
  // "run:phase" keys of the summaries opened in full.
  expanded: {},
  // Per run id: where its Stop action stands.
  stopActions: {},
  // Per run id: a change request the server took but /api/runs does not
  // show yet, as { iteration, until }.
  asked: {},
  // Per run: a "Fix review comments" request in flight, or its error.
  reviewFix: {},
};

// ---------- data ----------

// Agents write summaries in markdown. Only the marks are dropped: the words
// stay plain text, one clean line per source line.
function plainSummary(value) {
  const raw = text(value);
  if (!raw) return null;
  const lines = [];
  for (const source of raw.split(/\r?\n/)) {
    let line = source.trim();
    // Code fences and rules carry no words.
    if (/^(`{3,}|~{3,})/.test(line) || /^([-*_])(\s*\1){2,}$/.test(line)) continue;
    // Code spans are set aside first: a glob like src/**/*.ts or a name like
    // __init__ inside one must keep its stars and underscores.
    const code = [];
    line = line
      .replace(/^>+\s*/, "")
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, "")
      .replace(/(`+)(.+?)\1/g, (_, ticks, inner) => `\u0000${code.push(inner.trim()) - 1}\u0000`)
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      // Only matched pairs that hug their words count as emphasis.
      .replace(/(\*\*|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
      .replace(/(^|[^\w])__(?=\S)(.+?)(?<=\S)__(?!\w|\.\w)/g, "$1$2")
      .replace(/(^|[\s(])([*_])(?=\S)([^*_]+?)(?<=\S)\2(?=$|[\s).,;:!?])/g, "$1$3")
      .replace(/\s+#+$/, "")
      .replace(/\u0000(\d+)\u0000/g, (_, index) => code[Number(index)])
      .trim();
    if (line) lines.push(line);
  }
  return lines.length ? lines.join("\n") : null;
}

function normalizePhase(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key = text(raw.key);
  if (!key) return null;
  return {
    key,
    label: text(raw.label) ?? titleCase(key),
    status: PHASE_STATUS_LABEL[raw.status] ? raw.status : "pending",
    model: text(raw.model),
    // The log route only accepts names like "reviewer" and "reviewer-2".
    agent: text(raw.agent) && /^[a-z]+(-\d+)?$/.test(raw.agent) ? raw.agent : null,
    startedAt: text(raw.startedAt),
    finishedAt: text(raw.finishedAt),
    summary: plainSummary(raw.summary),
    round: count(raw.round) || 1,
    tokens: normalizeTokens(raw.tokens),
  };
}

function normalizeTokens(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tokens = { input: count(raw.input) ?? 0, output: count(raw.output) ?? 0, cacheRead: count(raw.cacheRead) ?? 0 };
  return tokens.input || tokens.output || tokens.cacheRead ? tokens : null;
}

const CHECK_RESULTS = new Set(["pass", "fail", "human"]);

function normalizeRound(raw) {
  if (!raw || typeof raw !== "object" || !count(raw.round)) return null;
  return {
    round: count(raw.round),
    pass: raw.pass === true ? true : raw.pass === false ? false : null,
    iteration: count(raw.iteration) || null,
    checks: Array.isArray(raw.checks)
      ? raw.checks
          .filter((c) => c && typeof c === "object" && text(c.step))
          .map((c) => ({
            step: c.step,
            result: CHECK_RESULTS.has(c.result) ? c.result : "human",
            evidence: text(c.evidence),
          }))
      : [],
    issues: Array.isArray(raw.issues) ? raw.issues.map(text).filter(Boolean) : [],
  };
}

function normalizeFeedback(raw) {
  if (!raw || typeof raw !== "object" || !text(raw.text)) return null;
  return { at: text(raw.at), text: raw.text, iteration: count(raw.iteration) || null };
}

function normalizeAttempt(raw) {
  if (!raw || typeof raw !== "object" || !count(raw.iteration)) return null;
  return {
    iteration: count(raw.iteration),
    status: RUN_STATUS_LABEL[raw.status] ? raw.status : null,
    outcome: raw.outcome === "ready" || raw.outcome === "needs_human" ? raw.outcome : null,
    finishedAt: text(raw.finishedAt),
    prUrl: safeUrl(raw.prUrl),
  };
}

function normalizeFile(raw) {
  if (!raw || typeof raw !== "object" || !text(raw.path)) return null;
  return { path: raw.path, added: count(raw.added) ?? 0, removed: count(raw.removed) ?? 0 };
}

// The files a refused push named, with why each was flagged. Older answers
// and run files only have the sentence.
function normalizeHeld(raw) {
  const files = (Array.isArray(raw?.files) ? raw.files : [])
    .filter((f) => f && typeof f === "object" && text(f.path))
    .map((f) => ({ path: f.path, reason: text(f.reason) }));
  return files.length ? { files, total: Math.max(count(raw.filesTotal) ?? 0, files.length) } : null;
}

function normalizeRun(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = text(raw.id);
  if (!id || !/^[A-Z][A-Z0-9]{0,9}-\d+$/.test(id)) return null;
  return {
    id,
    title: text(raw.title) ?? "Untitled issue",
    branch: text(raw.branch),
    base: text(raw.base),
    status: RUN_STATUS_LABEL[raw.status] ? raw.status : "queued",
    startedAt: text(raw.startedAt),
    finishedAt: text(raw.finishedAt),
    phases: Array.isArray(raw.phases) ? raw.phases.map(normalizePhase).filter(Boolean) : [],
    commits: Array.isArray(raw.commits)
      ? raw.commits
          .filter((c) => c && typeof c === "object" && text(c.sha))
          .map((c) => ({ sha: c.sha, subject: text(c.subject) ?? "" }))
      : [],
    prUrl: safeUrl(raw.prUrl),
    // Absent on older runs and on runs whose report phase did not publish.
    artifactUrl: safeUrl(raw.artifactUrl),
    // The same page at an address the sandboxed Report frame can load.
    reportFrameUrl: safeUrl(raw.reportFrameUrl),
    // Set while this finished run keeps its phone on for the owner.
    phoneHold: typeof raw.phoneHold?.until === "string" ? { until: raw.phoneHold.until } : null,
    canOpenPhone: raw.canOpenPhone === true,
    videoUrl: safeUrl(raw.videoUrl),
    webVideoUrl: safeUrl(raw.webVideoUrl),
    error: text(raw.error),
    // Fields of the planned pipeline; older runs leave them empty.
    scope: SCOPE_LABEL[raw.scope] ? raw.scope : null,
    outcome: raw.outcome === "ready" || raw.outcome === "needs_human" ? raw.outcome : null,
    round: count(raw.round) || null,
    maxRounds: count(raw.maxRounds) || null,
    skip: Array.isArray(raw.skip) ? raw.skip : [],
    plan: text(raw.plan),
    rounds: Array.isArray(raw.rounds) ? raw.rounds.map(normalizeRound).filter(Boolean) : [],
    // Change requests: 1 is the first attempt, each request adds one.
    iteration: count(raw.iteration) || 1,
    feedback: Array.isArray(raw.feedback) ? raw.feedback.map(normalizeFeedback).filter(Boolean) : [],
    history: Array.isArray(raw.history) ? raw.history.map(normalizeAttempt).filter(Boolean) : [],
    // "Fix review comments" attempts: the PR they push to and the merge state.
    ship: raw.ship && count(raw.ship.pr) ? { pr: count(raw.ship.pr) } : null,
    merge:
      raw.merge && typeof raw.merge === "object" && text(raw.merge.status)
        ? { status: raw.merge.status, reason: text(raw.merge.reason) }
        : null,
    files: Array.isArray(raw.files) ? raw.files.map(normalizeFile).filter(Boolean) : [],
    prError:
      raw.prError && typeof raw.prError === "object" && text(raw.prError.code)
        ? { code: raw.prError.code, message: text(raw.prError.message), held: normalizeHeld(raw.prError), check: text(raw.prError.check) }
        : null,
    // What another provider's model said about this attempt's commit.
    check: normalizeCheck(raw.check),
    phoneWait: normalizePhoneWait(raw),
  };
}

// Only a running run stands in line: a stale value must not outlive the run.
function normalizePhoneWait(raw) {
  const wait = raw.phoneWait;
  if (raw.status !== "running" || !wait || typeof wait !== "object") return null;
  return { holder: text(wait.holder), ahead: count(wait.ahead) ?? 0, since: text(wait.since) };
}

// The step that stands in line for the agent phone, if this is it.
function waitsForPhone(run, phase) {
  return Boolean(run.phoneWait) && phase?.key === "walkthrough" && phase.status === "running";
}

function selectedRun() {
  return state.runs?.find((run) => run.id === state.selectedRunId) ?? null;
}

function defaultRun(runs) {
  return runs.find((run) => run.status === "running") ?? runs[0] ?? null;
}

// The phase a run is "on": used for the icon, the sub line and the log.
function currentPhase(run) {
  return (
    run.phases.find((p) => p.status === "running") ??
    run.phases.find((p) => p.status === "failed") ??
    [...run.phases].reverse().find((p) => p.status === "done") ??
    run.phases[0] ??
    null
  );
}

function autoLogPhase(run) {
  const withAgent = run.phases.filter((p) => p.agent);
  return (
    withAgent.find((p) => p.status === "running") ??
    withAgent.find((p) => p.status === "failed") ??
    [...withAgent].reverse().find((p) => p.status === "done") ??
    withAgent[0] ??
    null
  );
}

function logPhase(run) {
  if (!run) return null;
  const pinned = run.phases.find((p) => p.key === state.pinnedPhaseKey && p.agent);
  return pinned ?? autoLogPhase(run);
}

function describeRun(run) {
  const phase = currentPhase(run);
  switch (run.status) {
    case "queued":
      return "Waiting for a sandbox";
    case "running":
      if (waitsForPhone(run, phase)) return phoneWaitText(run);
      return firstLine(phase?.summary) ?? (phase ? `${phase.label} in progress` : "Starting");
    case "done":
      if (run.prUrl) return "Pull request opened";
      return run.commits.length
        ? `Finished with ${plural(run.commits.length, "commit")}`
        : "Finished, no commits";
    case "failed":
      return phase?.status === "failed" ? `Failed in ${phase.label}` : "Failed";
    case "blocked":
      return "Blocked, needs a human";
    case "stopped":
      return phase && phase.status !== "pending" ? `Stopped in ${phase.label}` : "Stopped";
    default:
      return "";
  }
}

// List rows have one line, so they take the first of a long summary.
function firstLine(summary) {
  return summary ? summary.split("\n")[0] : null;
}

function runIcon(run) {
  if (run.status === "done") return "check";
  if (run.status === "queued") return "clock";
  if (run.status === "blocked") return "alert";
  if (run.status === "stopped") return "stop";
  const phase = currentPhase(run);
  if (phase?.key === "check") return "shield";
  return phase?.agent ?? (ICONS[phase?.key] ? phase.key : "runs");
}

// Where a run ended up, worded the same in the header and in every list.
function runOutcome(run, { long = false } = {}) {
  if (run.status === "stopped") return { tone: "stopped", label: "Stopped" };
  if (run.outcome === "ready") return { tone: "done", label: run.prUrl ? "PR opened" : "Ready for PR" };
  if (run.outcome === "needs_human") return { tone: "blocked", label: "Needs a human" };
  if (long && run.status === "running" && run.round > 1) {
    const max = run.maxRounds;
    return { tone: "running", label: max ? `Running round ${run.round} of ${max}` : `Running round ${run.round}` };
  }
  return { tone: run.status, label: RUN_STATUS_LABEL[run.status] };
}

function outcomePill(run, options) {
  const outcome = runOutcome(run, options);
  return statusPill(outcome.tone, outcome.label);
}

function roundText(run) {
  if (!run.round) return null;
  const max = run.maxRounds;
  if (run.status === "running" || run.status === "queued") {
    return max ? `Round ${run.round} of ${max}` : `Round ${run.round}`;
  }
  return plural(run.round, "round");
}

function runTokens(run) {
  const total = { input: 0, output: 0, cacheRead: 0 };
  let any = false;
  for (const phase of run.phases) {
    if (!phase.tokens) continue;
    any = true;
    total.input += phase.tokens.input;
    total.output += phase.tokens.output;
    total.cacheRead += phase.tokens.cacheRead;
  }
  return any ? total : null;
}

// Fix rounds happened when the walkthrough sent the work back at least once.
function hadFixRounds(run) {
  return (run.round ?? 1) > 1 || run.rounds.some((r) => r.pass === false && r.round < (run.round ?? 1));
}

// ---------- rendering helpers ----------

function commandBlock(command) {
  const code = h("code", { class: "command-text" }, command);
  const button = h("button", { class: "copy", type: "button" }, "Copy");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(command);
      button.textContent = "Copied";
    } catch {
      // No clipboard permission: select the text so Ctrl+C still works.
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "Selected";
    }
    setTimeout(() => (button.textContent = "Copy"), 1600);
  });
  return h("div", { class: "command" }, h("span", { class: "command-prompt", "aria-hidden": "true" }, "$"), code, button);
}

function emptyState({ iconName, title, body, command, tone }) {
  return h(
    "div",
    { class: "empty", dataset: { tone: tone ?? "neutral" } },
    h("span", { class: "empty-icon" }, icon(iconName)),
    h("h2", { class: "empty-title" }, title),
    h("p", { class: "empty-body" }, body),
    command ? commandBlock(command) : null,
  );
}

function skeletonRows(count, className) {
  return Array.from({ length: count }, (_, i) =>
    h("div", { class: `skeleton ${className}`, style: `animation-delay:${i * 90}ms`, "aria-hidden": "true" }),
  );
}

// One row shape for Activity, Agents and Runs so the three lists stay alike.
function listRow({ key, iconName, tone, heading, sub, meta, time, status, statusLabel, selected, onSelect, trailing }) {
  const button = h(
    "button",
    {
      class: "row-main",
      type: "button",
      "aria-pressed": selected === undefined ? null : String(selected),
      dataset: { focusKey: key },
      onclick: onSelect,
    },
    h("span", { class: "row-icon", dataset: { status: tone } }, icon(iconName)),
    h(
      "span",
      { class: "row-text" },
      h("span", { class: "row-heading" }, heading),
      h("span", { class: "row-sub" }, sub),
      meta ? h("span", { class: "row-meta" }, meta) : null,
    ),
    h(
      "span",
      { class: "row-side" },
      time,
      h("span", { class: "row-status" }, statusDot(status), h("span", { class: "sr-only" }, statusLabel)),
    ),
  );
  return h("li", { class: "row", dataset: { selected: String(Boolean(selected)), status } }, button, trailing ?? null);
}

// ---------- views ----------

function renderActivity() {
  const runs = state.runs;
  const signature = JSON.stringify([runs, state.selectedRunId, state.online]);
  renderInto(dom.activityList, signature, () => {
    if (runs === null) return skeletonRows(4, "skeleton-row");
    return h(
      "ul",
      { class: "rows" },
      runs.map((run) =>
        listRow({
          key: `activity:${run.id}`,
          iconName: runIcon(run),
          tone: run.status,
          heading: [idChip(run.id), h("span", { class: "row-title", title: run.title }, run.title)],
          sub: describeRun(run),
          meta: listMeta(run),
          time: timeLabel("relative", run.finishedAt ?? run.startedAt, "row-time"),
          status: run.status,
          statusLabel: RUN_STATUS_LABEL[run.status],
          selected: run.id === state.selectedRunId,
          onSelect: () => selectRun(run.id),
          trailing: run.artifactUrl
            ? h(
                "a",
                {
                  class: "icon-button row-report",
                  href: run.artifactUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  title: "Open report",
                  "aria-label": `Open the ${run.id} report (new tab)`,
                  dataset: { focusKey: `activity-report:${run.id}` },
                },
                icon("report"),
              )
            : null,
        }),
      ),
    );
  });
}

function listMeta(run) {
  const rounds = roundText(run);
  return [outcomePill(run), attemptChip(run), rounds ? h("span", { class: "row-meta-text" }, rounds) : null];
}

// "Attempt 2" after a change request; fix rounds keep the word "round".
function attemptChip(run) {
  if (run.iteration < 2) return null;
  return h("span", { class: "attempt-chip", title: `Attempt ${run.iteration}: started again after your request` }, icon("ask"), `Attempt ${run.iteration}`);
}

const FINISHED = new Set(["done", "failed", "blocked", "stopped"]);

function canAsk(run) {
  return state.canStartRuns && FINISHED.has(run.status);
}

// The PR of this run or of an earlier attempt: review fixes push to it.
function pullUrl(run) {
  return run.prUrl ?? [...run.history].reverse().find((h) => h.prUrl)?.prUrl ?? null;
}

function pullLink(url, focusKey, label = "Pull request") {
  return h(
    "a",
    { class: "row-link", href: url, target: "_blank", rel: "noopener noreferrer", dataset: { focusKey } },
    label,
    h("span", { class: "sr-only" }, " (new tab)"),
    icon("external"),
  );
}

const reviewBot = () => state.project?.reviewBot ?? "the review bot";
const baseBranch = () => state.project?.baseBranch ?? "the base branch";
const mergeWord = (status) =>
  ({
    waiting: `Merge waits on ${reviewBot()} and CI`,
    merged: `Merged into ${baseBranch()}`,
    comments: "New review comments",
    stopped: "Not merged",
  })[status] ?? status;

function mergeLine(run) {
  if (!run.merge) return null;
  const tone = run.merge.status === "merged" ? "done" : run.merge.status === "waiting" ? "running" : "blocked";
  return h(
    "p",
    { class: "merge-line", dataset: { tone } },
    icon("pr"),
    mergeWord(run.merge.status),
    run.merge.reason ? h("span", { class: "merge-reason" }, `: ${run.merge.reason}`) : null,
  );
}

async function fixReviewComments(run) {
  if (state.reviewFix[run.id]?.busy) return;
  state.reviewFix = { ...state.reviewFix, [run.id]: { busy: true, error: null } };
  render();
  let error = null;
  let answer = null;
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(run.id)}/review-fix`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(90_000),
    });
    answer = await res.json().catch(() => null);
    if (!res.ok) error = text(answer?.message) ?? `The server refused it (${res.status}).`;
  } catch {
    error = "No answer from the dashboard server.";
  }
  state.reviewFix = { ...state.reviewFix, [run.id]: { busy: false, error } };
  if (error) {
    dom.announcer.textContent = error;
    render();
    return;
  }
  onAsked(run.id, count(answer?.iteration) || run.iteration + 1, "Fix the open review comments, then push and merge");
}

function phaseTiming(phase) {
  if (phase.status === "running" && phase.startedAt) {
    return h("span", { class: "step-time" }, timeLabel("elapsed", phase.startedAt, "step-elapsed"));
  }
  const start = parseTime(phase.startedAt);
  const end = parseTime(phase.finishedAt);
  if (start !== null && end !== null) {
    return h("span", { class: "step-time" }, formatDuration(end - start));
  }
  return null;
}

function stepGlyph(status, waiting) {
  // A spinner would say the agent works; in line for the phone it does not.
  if (waiting) return icon("clock");
  if (status === "done") return icon("check");
  if (status === "failed") return icon("cross");
  if (status === "skipped") return icon("minus");
  if (status === "running") return h("span", { class: "spinner", "aria-hidden": "true" });
  return null;
}

// ---------- push and open the PR ----------

function prPhase(run) {
  return run.phases.find((p) => p.key === "pr") ?? null;
}

// A finished run whose branch was never pushed. The POST is the real gate.
function canOpenPr(run) {
  return state.canStartRuns && run.status === "done" && !run.prUrl && prPhase(run)?.status !== "running";
}

function prAction(id) {
  return state.prActions[id] ?? { stage: "idle", error: null, sensitive: null, held: null, check: null, attempt: null, startedAt: null };
}

function setPrAction(id, patch, focusKey) {
  state.prActions = { ...state.prActions, [id]: { ...prAction(id), ...patch } };
  render();
  if (focusKey) focusInPipeline(focusKey);
}

function focusInPipeline(focusKey) {
  // A push can take a while. If the user moved on to another part of the
  // page meanwhile, the answer must not pull focus back.
  const active = document.activeElement;
  if (active && active !== document.body && !dom.pipelineBody.contains(active)) return;
  for (const el of dom.pipelineBody.querySelectorAll("[data-focus-key]")) {
    if (el.dataset.focusKey === focusKey) {
      el.focus();
      return;
    }
  }
}

// The refusal for CI and build files, from this page or from a failed auto
// PR. Newer runs carry the code; older ones only the wording on the phase.
function autoPrHeldBack(run) {
  if (run.prError) return run.prError.code === "sensitive_paths" ? (run.prError.message ?? SENSITIVE_FALLBACK) : null;
  const fromPhase = prPhase(run);
  return fromPhase?.status === "failed" && SENSITIVE_SUMMARY.test(fromPhase.summary ?? "") ? fromPhase.summary : null;
}

// A refusal is about the commits it looked at. Once the run went on, its
// sentence and file list say nothing about what "Push anyway" would send.
const attemptOf = (run) => `${run.startedAt}:${run.iteration}:${run.commits.length}`;

function refusedHere(run) {
  const act = prAction(run.id);
  return act.attempt === attemptOf(run) ? act : null;
}

function sensitiveNote(run) {
  return autoPrHeldBack(run) ?? refusedHere(run)?.sensitive ?? null;
}

// The files behind that refusal, when the server sent them as a list.
function heldBack(run) {
  return autoPrHeldBack(run) ? (run.prError?.held ?? null) : (refusedHere(run)?.held ?? null);
}

const heldList = setupHeldFiles({ onChange: () => render(), focus: focusInPipeline });

// Why the independent check holds this push: written on the run when it
// ended, or the answer to a push tried from this page.
function checkNote(run) {
  return run.prError?.check ?? refusedHere(run)?.check ?? null;
}

const checkList = setupCheckFindings({ onChange: () => render(), focus: focusInPipeline });

const SENSITIVE_FALLBACK = "The branch changes files that run in CI or build tooling. Read the diff first.";
// The rows under it name the files, so the sentence does not repeat them.
const SENSITIVE_LISTED = "The branch changes files that run in CI, in builds or steer later agents. Read them before you push.";

const PR_ERRORS = {
  forbidden: "This login is not allowed to push.",
  not_done: "Only finished runs can open a PR.",
  pr_exists: "This run already has a PR.",
  no_commits: "The run made no commits, so there is nothing to push.",
  branch_missing: "The branch no longer exists on this machine.",
  run_not_found: "The server no longer has this run.",
  push_failed: "The push to GitHub failed.",
  pr_failed: "The branch was pushed, but GitHub did not open the PR.",
};
const PR_NO_ANSWER = "No answer from the dashboard server. Check GitHub before trying again.";

// `allow`: the holds this page showed and the owner said yes to.
async function sendPr(run, allow) {
  if (prAction(run.id).stage === "sending") return;
  setPrAction(run.id, { stage: "sending", error: null, startedAt: new Date().toISOString() }, `pr-progress:${run.id}`);

  let outcome;
  try {
    // A plain click sends no body: the server reads one only as the answer
    // to the second warning.
    const init = allow
      ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(allow) }
      : { method: "POST" };
    const res = await fetch(`/api/runs/${encodeURIComponent(run.id)}/pr`, {
      ...init,
      signal: AbortSignal.timeout(PR_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    if (res.ok) outcome = { prUrl: safeUrl(body?.prUrl) };
    else {
      const code = text(body?.error);
      const message = text(body?.message)?.trim() ?? PR_ERRORS[code] ?? `The server refused the push (${res.status}).`;
      const check = text(body?.check);
      if (code === "sensitive_paths") outcome = { sensitive: message, held: normalizeHeld(body), check };
      else if (code === "check_held" && check) outcome = { check };
      else outcome = { error: message };
    }
  } catch {
    // The push may have landed before the connection dropped.
    outcome = { error: PR_NO_ANSWER };
  }

  if (outcome.sensitive || outcome.check || outcome.error) {
    // A refusal names everything that still holds the push: it replaces what was shown.
    const refused = Boolean(outcome.sensitive || outcome.check);
    setPrAction(
      run.id,
      {
        stage: "idle",
        error: outcome.error ?? null,
        sensitive: refused ? (outcome.sensitive ?? null) : prAction(run.id).sensitive,
        held: refused ? (outcome.held ?? null) : prAction(run.id).held,
        check: refused ? (outcome.check ?? null) : prAction(run.id).check,
        attempt: refused ? attemptOf(run) : prAction(run.id).attempt,
      },
      `pr-open:${run.id}`,
    );
    if (outcome.error === PR_NO_ANSWER) pollRuns();
    return;
  }

  // Fixture mode answers with the link only; the real server rewrites the run.
  if (outcome.prUrl) state.openedPrs = { ...state.openedPrs, [run.id]: outcome.prUrl };
  const { [run.id]: _done, ...rest } = state.prActions;
  state.prActions = rest;
  dom.announcer.textContent = `Pull request opened for ${run.id}`;
  // Shown at once from the answer: a poll already in flight may still carry
  // the run without its link, and the button must not come back meanwhile.
  if (state.runs) state.runs = state.runs.map(withOpenedPr);
  render();
  focusInPipeline("pr-link");
  pollRuns();
}

function renderPrAction(run) {
  if (!canOpenPr(run)) return null;
  let act = prAction(run.id);
  // A question left open belongs to the attempt it was asked about: a new
  // attempt may be held for reasons this page has not shown yet.
  if (act.stage.startsWith("confirm") && act.asked !== attemptOf(run)) act = { ...act, stage: "idle" };
  const sensitive = sensitiveNote(run);
  const held = sensitive ? heldBack(run) : null;
  const checked = checkNote(run);
  const warned = Boolean(sensitive || checked);
  const base = run.base ? run.base.replace(/^origin\//, "") : null;
  const branch = run.branch ?? "the branch";

  if (act.stage === "sending") {
    return h(
      "div",
      { class: "pr-action", role: "status", tabindex: "-1", dataset: { focusKey: `pr-progress:${run.id}` } },
      h(
        "p",
        { class: "pr-progress" },
        h("span", { class: "spinner", "aria-hidden": "true" }),
        h("span", null, `Pushing ${branch} and opening the PR. This can take 20 seconds.`),
        timeLabel("elapsed", act.startedAt, "step-time"),
      ),
    );
  }

  if (act.stage === "confirm" || act.stage === "confirm-sensitive") {
    const risky = act.stage === "confirm-sensitive";
    const question = risky
      ? [sensitive ? "These files run with repo secrets in CI." : null, checked ? "The independent check wants this change read first." : null, "Push anyway?"].filter(Boolean).join(" ")
      : `Push ${branch} to GitHub and open a PR${base ? ` against ${base}` : ""}?`;
    return h(
      "div",
      { class: "pr-action", dataset: { tone: risky ? "warn" : "neutral" } },
      // Focus lands on the question, not Confirm: a held Enter must not push.
      h("p", { class: "pr-question", tabindex: "-1", dataset: { focusKey: `pr-question:${run.id}` } }, question),
      h(
        "div",
        { class: "pr-buttons" },
        h(
          "button",
          {
            class: risky ? "btn btn-warn" : "btn btn-primary",
            type: "button",
            dataset: { focusKey: `pr-confirm:${run.id}` },
            onclick: () => sendPr(run, risky ? { allowSensitive: Boolean(sensitive), allowCheck: Boolean(checked) } : null),
          },
          risky ? "Push anyway" : "Confirm",
        ),
        h(
          "button",
          {
            class: "btn btn-ghost",
            type: "button",
            dataset: { focusKey: `pr-cancel:${run.id}` },
            onclick: () => setPrAction(run.id, { stage: "idle" }, `pr-open:${run.id}`),
          },
          "Cancel",
        ),
      ),
    );
  }

  return h(
    "div",
    { class: "pr-action", dataset: { tone: warned ? "warn" : "neutral" } },
    sensitive ? h("p", { class: "pr-warning" }, icon("alert"), h("span", null, held ? SENSITIVE_LISTED : sensitive)) : null,
    held ? heldList.view(run, held) : null,
    checked ? h("div", { class: "check-held", dataset: { after: String(Boolean(sensitive)) } }, checkList.view(run, checked)) : null,
    // Always in the tree: a live region only speaks when its text changes.
    h("p", { class: "pr-error", role: "alert" }, act.error ?? ""),
    h(
      "div",
      { class: "pr-buttons" },
      h(
        "button",
        {
          class: warned ? "btn btn-warn" : "btn btn-primary",
          type: "button",
          dataset: { focusKey: `pr-open:${run.id}` },
          onclick: () =>
            setPrAction(
              run.id,
              { stage: warned ? "confirm-sensitive" : "confirm", error: null, asked: attemptOf(run) },
              `pr-question:${run.id}`,
            ),
        },
        warned ? null : icon("pr"),
        warned ? "Push anyway" : "Push and open PR",
      ),
    ),
  );
}

function stepSummary(run, phase) {
  if (phase.key === "pr") {
    // The amber note below already carries the file list.
    if (autoPrHeldBack(run)) return "Auto PR held this branch back.";
    if (run.prError?.check && canOpenPr(run)) return "Held back by the independent check.";
    if (phase.status === "failed" && !phase.summary && run.prError?.message) return run.prError.message;
    const waiting = run.status === "running" || run.status === "queued";
    if (state.autoPr && waiting && phase.status === "pending") return "Opens automatically when the run finishes";
  }
  // The run keeps the result apart from the step, so no agent can read it there.
  if (phase.key === "check" && run.check && phase.status !== "running" && phase.status !== "pending") return checkLine(run.check);
  if (waitsForPhone(run, phase)) return phoneWaitText(run);
  if (phase.key === "walkthrough" && !phase.summary) {
    const verdict = walkthroughVerdict(run, phase);
    if (verdict) return verdict;
  }
  return (
    phase.summary ??
    (phase.status === "skipped"
      ? run.skip.includes(phase.key) ? "Not needed this time" : "Skipped"
      : phase.status === "running"
        ? "In progress"
        : phase.status === "done"
          ? "Finished"
          : phase.status === "failed"
            ? "Failed"
            : (PHASE_FALLBACK[phase.key] ?? "Waiting"))
  );
}

// Only these repeat; a later step also carries the number of the last round.
function repeats(run, phase) {
  const at = (key) => run.phases.findIndex((p) => p.key === key);
  const i = run.phases.indexOf(phase);
  return i >= at("implement") && i <= at("walkthrough");
}

function walkthroughVerdict(run, phase) {
  // An earlier attempt's result says nothing about this one.
  const latest = run.rounds.filter((r) => (r.iteration ?? 1) === (run.iteration ?? 1)).sort((a, b) => b.round - a.round)[0];
  if (!latest) return null;
  const tally = checkTally(latest.checks);
  if (phase.status === "running" && latest.round < phase.round) {
    return `Round ${latest.round} sent back (${tally}). Walking round ${phase.round} now.`;
  }
  if (latest.round !== phase.round || !tally) return null;
  return latest.pass ? `All checks passed: ${tally}` : `Sent back: ${tally}`;
}

function stepStats(run, phase) {
  const tokens = tokensLine(phase.tokens);
  const round = repeats(run, phase) && phase.round > 1 ? phase.round : null;
  if (!tokens && !round) return null;
  return h(
    "span",
    { class: "step-stats" },
    round ? h("span", { class: "round-chip" }, `round ${round}`) : null,
    tokens ? h("span", { class: "step-tokens", title: tokensTitle(phase.tokens) }, tokens) : null,
  );
}

function renderStep(run, phase, activeLogKey) {
  const expandKey = `${run.id}:${phase.key}`;
  const expanded = Boolean(state.expanded[expandKey]);
  const summaryId = `summary-${run.id}-${phase.key}`;

  const body = [
    h(
      "span",
      { class: "step-text" },
      h("span", { class: "step-label" }, phase.label, modelBadge(phase.model), stepStats(run, phase)),
      h("span", { class: "step-summary", id: summaryId, dataset: { expanded: String(expanded) } }, stepSummary(run, phase)),
    ),
    h(
      "span",
      { class: "step-side" },
      // The step card of this phase is a plain div, so a link may sit in it.
      phase.key === "pr" && phase.status === "done" && pullUrl(run) ? pullLink(pullUrl(run), "step-pr-link", "Open on GitHub") : null,
      phaseTiming(phase),
      h("span", { class: "step-glyph" }, stepGlyph(phase.status, waitsForPhone(run, phase))),
      h("span", { class: "sr-only" }, waitsForPhone(run, phase) ? "Waiting for the phone" : PHASE_STATUS_LABEL[phase.status]),
    ),
  ];

  // Only phases with an agent have a feed and a log, so only those are buttons.
  const selected = phase.key === activeLogKey;
  const card = phase.agent
    ? h(
        "button",
        {
          class: "step-card",
          type: "button",
          "aria-pressed": String(selected),
          title: `Show what happened in ${phase.label}`,
          dataset: { focusKey: `step:${phase.key}` },
          onclick: () => selectPhase(phase.key),
        },
        body,
      )
    : h("div", { class: "step-card" }, body);

  // Outside the card: the card may be a button, and buttons do not nest.
  // Shown by syncSummaryToggles only when the summary is cut short.
  const more = h(
    "button",
    {
      class: "step-more",
      type: "button",
      // Starts visible so focus can return to it after a rebuild;
      // syncSummaryToggles hides it before paint when nothing is cut.
      "aria-expanded": String(expanded),
      "aria-controls": summaryId,
      dataset: { focusKey: `more:${phase.key}` },
      onclick: () => {
        const { [expandKey]: was, ...rest } = state.expanded;
        state.expanded = was ? rest : { ...rest, [expandKey]: true };
        render();
      },
    },
    expanded ? "Show less" : "Show all",
    h("span", { class: "sr-only" }, ` of the ${phase.label} summary`),
  );

  return h(
    "li",
    { class: "step", dataset: { status: phase.status, selected: String(selected), key: phase.key } },
    // The rail cell is as tall as the card, so the node stays level with
    // the card when a summary toggle or the PR panel sits below it.
    h("span", { class: "step-rail", "aria-hidden": "true" }, h("span", { class: "step-node" })),
    card,
    more,
    phase.key === "pr" ? renderPrAction(run) : null,
  );
}

// The loop from Walkthrough back to Implement spans steps of any height, so
// it is measured after layout instead of drawn per step.
function syncLoop() {
  const steps = dom.pipelineBody.querySelector(".steps-wrap[data-loop]");
  if (!steps) return;
  const from = steps.querySelector('.step[data-key="implement"] .step-node');
  const to = steps.querySelector('.step[data-key="walkthrough"] .step-node');
  const loop = steps.querySelector(".loop");
  if (!from || !to || !loop) return;
  const base = steps.getBoundingClientRect().top;
  const top = from.getBoundingClientRect().top + from.offsetHeight / 2 - base;
  const bottom = to.getBoundingClientRect().top + to.offsetHeight / 2 - base;
  loop.style.transform = `translateY(${top}px)`;
  loop.style.height = `${Math.max(0, bottom - top)}px`;
}

function loopMarker(run) {
  const back = Math.max(0, (run.round ?? 1) - 1);
  return h(
    "div",
    { class: "loop", "aria-hidden": "true" },
    h("span", { class: "loop-label" }, back === 1 ? "1 fix" : `${back} fixes`),
  );
}

// The clamp is CSS, so only the browser knows which summaries it cut.
function syncSummaryToggles() {
  for (const more of dom.pipelineBody.querySelectorAll(".step-more")) {
    const summary = document.getElementById(more.getAttribute("aria-controls"));
    if (!summary) continue;
    const open = more.getAttribute("aria-expanded") === "true";
    more.hidden = !open && summary.scrollHeight <= summary.clientHeight + 1;
  }
}

function renderRunHeader(run) {
  const tokens = runTokens(run);
  const canStop = state.canStartRuns && run.status === "running";
  const stopping = stopAction(run.id).stage === "stopping";
  return h(
    "div",
    { class: "run-head" },
    h(
      "div",
      { class: "run-head-top" },
      idChip(run.id),
      h("p", { class: "run-title" }, run.title),
      outcomePill(run, { long: true }),
    ),
    h(
      "div",
      { class: "run-meta" },
      run.scope ? h("span", { class: "scope-chip", dataset: { scope: run.scope } }, SCOPE_LABEL[run.scope]) : null,
      attemptChip(run),
      mergeLine(run),
      state.reviewFix[run.id]?.error ? h("p", { class: "merge-line", dataset: { tone: "blocked" }, role: "alert" }, state.reviewFix[run.id].error) : null,
      run.branch ? h("span", { class: "run-branch" }, icon("branch"), run.branch) : null,
      run.base ? h("span", { class: "run-base" }, `from ${run.base}`) : null,
      run.startedAt
        ? h("span", { class: "run-started" }, "started ", timeLabel("relative", run.startedAt, null))
        : null,
      tokens
        ? h("span", { class: "run-tokens", title: tokensTitle(tokens) }, h("span", { class: "sr-only" }, "Tokens: "), tokensLine(tokens))
        : null,
      run.prUrl || run.artifactUrl || canStop || canAsk(run)
      ? h(
          "div",
          { class: "run-links" },
          run.artifactUrl
            ? h(
                "button",
                {
                  class: "pr-link report-link",
                  type: "button",
                  dataset: { focusKey: "report-link" },
                  onclick: () => body.showTab("report", { focus: true }),
                },
                icon("report"),
                "Report",
              )
            : null,
          canAsk(run) && pullUrl(run) && state.project?.reviewBot && run.phases.some((p) => p.key === "walkthrough")
            ? h(
                "button",
                {
                  class: "pr-link review-fix-link",
                  type: "button",
                  "aria-disabled": String(Boolean(state.reviewFix[run.id]?.busy)),
                  dataset: { focusKey: `review-fix:${run.id}` },
                  title: `Send the open comments from ${reviewBot()} to the agents. They fix, push, and the PR merges into ${baseBranch()} when ${reviewBot()} and CI are clean.`,
                  onclick: () => fixReviewComments(run),
                },
                icon("pr"),
                state.reviewFix[run.id]?.busy ? "Reading comments" : "Fix review comments",
              )
            : null,
          canAsk(run)
            ? h(
                "button",
                {
                  class: "pr-link ask-link",
                  type: "button",
                  dataset: { focusKey: "ask-link", tone: run.status === "blocked" ? "blocked" : null },
                  onclick: () => body.openAsk(),
                },
                icon("ask"),
                run.status === "blocked" ? "Answer and continue" : "Request changes",
              )
            : null,
          run.prUrl
            ? h(
                "a",
                {
                  class: "pr-link",
                  href: run.prUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  dataset: { focusKey: "pr-link" },
                },
                icon("pr"),
                "Open pull request",
                h("span", { class: "sr-only" }, " (new tab)"),
                icon("external"),
              )
            : null,
          canStop
            ? h(
                "button",
                {
                  class: "btn btn-stop",
                  type: "button",
                  "aria-disabled": String(stopping),
                  dataset: { focusKey: `stop-open:${run.id}` },
                  onclick: () => {
                    if (stopAction(run.id).stage !== "idle") return;
                    setStopAction(run.id, { stage: "confirm", error: null }, `stop-question:${run.id}`);
                  },
                },
                stopping ? h("span", { class: "spinner", "aria-hidden": "true" }) : icon("stop"),
                stopping ? "Stopping" : "Stop",
              )
            : null,
          )
        : null,
    ),
    canStop ? renderStopAction(run) : null,
  );
}

// ---------- stop a run ----------

function stopAction(id) {
  return state.stopActions[id] ?? { stage: "idle", error: null };
}

function setStopAction(id, patch, focusKey) {
  state.stopActions = { ...state.stopActions, [id]: { ...stopAction(id), ...patch } };
  render();
  if (focusKey) focusInPipeline(focusKey);
}

async function sendStop(run) {
  if (stopAction(run.id).stage === "sending") return;
  setStopAction(run.id, { stage: "sending", error: null }, `stop-progress:${run.id}`);
  let error = null;
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(run.id)}/stop`, {
      method: "POST",
      signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
    });
    const answer = await res.json().catch(() => null);
    if (!res.ok) {
      const code = text(answer?.error);
      error =
        STOP_ERRORS[code] ??
        text(answer?.message) ??
        (res.status === 404 ? STOP_ERRORS.run_not_found : `The server refused to stop the run (${res.status}).`);
    }
  } catch {
    error = "No answer from the dashboard server. Check the run before trying again.";
  }
  if (error) {
    setStopAction(run.id, { stage: "idle", error }, `stop-open:${run.id}`);
    return;
  }
  dom.announcer.textContent = `Stopping ${run.id}`;
  // Stays until the run file says it is no longer running.
  setStopAction(run.id, { stage: "stopping", error: null }, `stop-open:${run.id}`);
  pollRuns();
}

function renderStopAction(run) {
  const act = stopAction(run.id);
  if (act.stage === "confirm" || act.stage === "sending") {
    const sending = act.stage === "sending";
    return h(
      "div",
      { class: "pr-action stop-action", dataset: { tone: "danger" } },
      // Focus lands on the question, not Stop: a held Enter must not stop it.
      h(
        "p",
        { class: "pr-question", tabindex: "-1", dataset: { focusKey: `stop-question:${run.id}` } },
        `Stop ${run.id}? The sandbox and its data are removed.`,
      ),
      h(
        "div",
        { class: "pr-buttons" },
        h(
          "button",
          {
            class: "btn btn-danger",
            type: "button",
            "aria-disabled": String(sending),
            dataset: { focusKey: sending ? `stop-progress:${run.id}` : `stop-confirm:${run.id}` },
            onclick: () => sendStop(run),
          },
          sending ? h("span", { class: "spinner", "aria-hidden": "true" }) : icon("stop"),
          sending ? "Stopping" : "Stop run",
        ),
        h(
          "button",
          {
            class: "btn btn-ghost",
            type: "button",
            "aria-disabled": String(sending),
            dataset: { focusKey: `stop-cancel:${run.id}` },
            onclick: () => {
              if (stopAction(run.id).stage === "sending") return;
              setStopAction(run.id, { stage: "idle" }, `stop-open:${run.id}`);
            },
          },
          "Cancel",
        ),
      ),
    );
  }
  if (act.stage === "stopping") {
    return h("p", { class: "stop-note", role: "status" }, "Stop sent. The run ends within a few seconds.");
  }
  // Always in the tree: a live region only speaks when its text changes.
  return h("p", { class: "pr-error stop-error", role: "alert" }, act.error ?? "");
}

// The reason a run stopped goes above the steps: it is the first thing
// to read on a failed or blocked run.
function renderCallout(run) {
  if (!run.error) return null;
  const blocked = run.status === "blocked";
  return h(
    "div",
    { class: "callout", dataset: { status: blocked ? "blocked" : "failed" } },
    h("span", { class: "callout-icon" }, icon(blocked ? "alert" : "cross")),
    h(
      "div",
      null,
      h("p", { class: "callout-title" }, blocked ? "Needs a human" : "Run failed"),
      h("p", { class: "callout-body" }, run.error),
    ),
  );
}

function renderSteps(run, activeLogKey) {
  if (!run.phases.length) return h("p", { class: "muted-note" }, "This run has not reported any phases yet.");
  const loop = hadFixRounds(run) && run.phases.some((p) => p.key === "implement") && run.phases.some((p) => p.key === "walkthrough");
  return h(
    "div",
    { class: "steps-wrap", dataset: { loop: loop ? "true" : null } },
    h("ol", { class: "steps" }, run.phases.map((phase) => renderStep(run, phase, activeLogKey))),
    loop ? loopMarker(run) : null,
    loop ? h("p", { class: "sr-only" }, `The walkthrough sent the work back to Implement ${plural((run.round ?? 1) - 1, "time")}.`) : null,
  );
}

function renderPipeline() {
  const run = selectedRun();
  const mode = state.runs === null ? (state.failedOnce ? "unreachable" : "loading") : state.runs.length === 0 ? "empty" : "ready";
  // Without runs there is nothing for the run list or the tabs to show, so
  // the empty state takes the whole view instead of three hollow panels.
  dom.orchestration.dataset.mode = mode;

  if (run?.phases.length) {
    const flow = run.phases.map((p) => p.label).join(" → ");
    if (dom.flow.textContent !== flow) dom.flow.textContent = flow;
  }

  const activeLogKey = logPhase(run)?.key ?? null;
  const held = run && canOpenPr(run) && sensitiveNote(run) ? heldBack(run) : null;
  if (held) heldList.sync(run, held);
  const findings = Boolean(run?.check && canOpenPr(run) && checkNote(run));
  if (findings) checkList.sync(run);
  const signature = JSON.stringify([
    mode,
    run,
    activeLogKey,
    state.canStartRuns,
    state.autoPr,
    run ? prAction(run.id) : null,
    run ? stopAction(run.id) : null,
    // Without this the header never shows "Reading comments" or why it was refused.
    run ? (state.reviewFix[run.id] ?? null) : null,
    // Which flagged files are open and how far their lines have loaded: left
    // out, an opened row would stay shut until something else changed.
    held ? heldList.signature(run, held) : null,
    // The same for the files the independent check's findings point at.
    findings ? checkList.signature(run) : null,
    state.expanded,
  ]);
  // Keeps the place inside an open diff when another one loads.
  rebuild(dom.pipelineBody, signature, () => {
    if (mode === "loading") return skeletonRows(4, "skeleton-step");
    if (mode === "unreachable") {
      return emptyState({
        iconName: "alert",
        tone: "failed",
        title: "Can't reach the dashboard server",
        body: "Start it from the crewlead folder, then this page picks up on its own.",
        command: SERVER_COMMAND,
      });
    }
    if (mode === "empty" || !run) {
      return emptyState({
        iconName: "orchestration",
        title: "No agent runs yet",
        body: "Start one from the crewlead folder with a Linear issue id. It shows up here within a few seconds.",
        command: agentCommand(),
      });
    }
    return [
      renderRunHeader(run),
      renderCallout(run),
      renderSteps(run, activeLogKey),
      // Older runs have no PR step to hold the button.
      prPhase(run) ? null : renderPrAction(run),
    ];
  });
  syncSummaryToggles();
  syncLoop();
}

// One box per issue in progress, with its agents inside. Finished work is on
// the Runs page.
function renderAgentsView() {
  const active = state.runs?.filter((run) => run.status === "running" || run.status === "queued") ?? [];
  const working = active.flatMap((run) => run.phases).filter((p) => p.agent && p.status === "running").length;
  dom.countAgents.textContent = working ? String(working) : "";
  renderInto(dom.agentsList, JSON.stringify([state.runs === null, active, state.failedOnce]), () => {
    if (state.runs === null) return state.failedOnce ? listUnreachable() : skeletonRows(3, "skeleton-row");
    if (!active.length) {
      return emptyState({ iconName: "agents", title: "No agents at work", body: "An issue shows here while agents work on it. Finished ones are under Runs." });
    }
    return h("ul", { class: "crews" }, active.map(crewBox));
  });
}

function crewBox(run) {
  const agents = run.phases.filter((p) => p.agent && p.status !== "skipped");
  // In the order of the workflow, so the box reads from top to bottom.
  const started = agents.filter((p) => p.startedAt);
  const next = agents.filter((p) => p.status === "pending").map((p) => p.label);
  return h(
    "li",
    { class: "crew" },
    h(
      "button",
      { class: "crew-head", type: "button", dataset: { focusKey: `crew:${run.id}` }, onclick: () => openRun(run.id, null) },
      idChip(run.id),
      h("span", { class: "crew-title" }, run.title),
      h("span", { class: "crew-open" }, "Open", icon("chevron")),
      h("span", { class: "crew-state" }, statusDot(run.status), describeRun(run), ", ", timeLabel("elapsed", run.startedAt)),
    ),
    started.length
      ? h(
          "ul",
          { class: "crew-agents" },
          started.map((phase) =>
            listRow({
              key: `agent:${run.id}:${phase.key}`,
              iconName: phase.agent,
              tone: phase.status,
              heading: [h("span", { class: "row-title" }, titleCase(phase.agent)), modelBadge(phase.model)],
              sub: waitsForPhone(run, phase) ? phoneWaitText(run) : phase.status === "running" ? "Working now" : (firstLine(phase.summary) ?? PHASE_STATUS_LABEL[phase.status]),
              time: phase.status === "running" ? timeLabel("elapsed", phase.startedAt, "row-time") : timeLabel("relative", phase.finishedAt ?? phase.startedAt, "row-time"),
              status: phase.status,
              statusLabel: PHASE_STATUS_LABEL[phase.status],
              onSelect: () => openRun(run.id, phase.key),
            }),
          ),
        )
      : null,
    next.length ? h("p", { class: "crew-next" }, "Up next: ", next.join(", ")) : null,
  );
}

function renderRunsView() {
  const runs = state.runs;
  dom.countRuns.textContent = runs ? String(runs.length) : "";
  renderInto(dom.runsList, JSON.stringify([runs, state.failedOnce]), () => {
    if (runs === null) return state.failedOnce ? listUnreachable() : skeletonRows(5, "skeleton-row");
    if (runs.length === 0) {
      return emptyState({
        iconName: "runs",
        title: "No agent runs yet",
        body: "Start one from the crewlead folder with a Linear issue id.",
        command: agentCommand(),
      });
    }
    return h(
      "ul",
      { class: "rows" },
      runs.map((run) =>
        listRow({
          key: `run:${run.id}`,
          iconName: runIcon(run),
          tone: run.status,
          heading: [idChip(run.id), h("span", { class: "row-title", title: run.title }, run.title)],
          sub: describeRun(run),
          meta: [
            listMeta(run),
            run.branch ? h("span", { class: "row-meta-text mono" }, run.branch) : null,
            h("span", { class: "row-meta-text" }, plural(run.commits.length, "commit")),
          ],
          time: timeLabel("relative", run.finishedAt ?? run.startedAt, "row-time"),
          status: run.status,
          statusLabel: RUN_STATUS_LABEL[run.status],
          onSelect: () => openRun(run.id, null),
          trailing: run.prUrl ? pullLink(run.prUrl, `run-pr:${run.id}`) : null,
        }),
      ),
    );
  });
}

function listUnreachable() {
  return emptyState({
    iconName: "alert",
    tone: "failed",
    title: "Can't reach the dashboard server",
    body: "Start it from the crewlead folder, then this page picks up on its own.",
    command: SERVER_COMMAND,
  });
}

function tickTimes() {
  const now = Date.now();
  for (const el of document.querySelectorAll("[data-tick]")) paintTime(el, now);
  paintUpdated(now);
}

function paintUpdated(now) {
  let label = "";
  if (!state.online && state.lastOkAt !== null) label = `Last update ${formatRelative(state.lastOkAt, now)}`;
  if (dom.updated.textContent !== label) dom.updated.textContent = label;
}

function renderLive() {
  const stateName = state.online ? "live" : state.failedOnce ? "offline" : "connecting";
  const label = { live: "Live", offline: "Offline", connecting: "Connecting" }[stateName];
  if (dom.live.dataset.state !== stateName) {
    dom.live.dataset.state = stateName;
    dom.liveLabel.textContent = label;
  }
  paintUpdated(Date.now());
}

function renderView() {
  for (const view of VIEWS) $(`view-${view}`).hidden = view !== state.view;
  for (const link of document.querySelectorAll(".nav-item")) {
    if (link.dataset.view === (state.view === "workflows" ? "orchestration" : state.view)) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function render() {
  renderLive();
  renderView();
  renderPipeline();
  renderActivity();
  renderAgentsView();
  renderRunsView();
  renderOutputHeader();
  renderLogAgents();
  chat.onRuns();
  body.render(selectedRun(), { canStartRuns: state.canStartRuns });
  syncLead();
}

// The lead's thread sits in the Lead tab while that is on screen.
function syncLead() {
  if (state.view === "chat") return;
  const panel = state.view === "orchestration" ? body.leadPanel() : null;
  if (panel) chat.showBeside(selectedRun().id, panel);
  else chat.hide();
}

// ---------- output terminal ----------

function logTarget() {
  const run = selectedRun();
  const phase = logPhase(run);
  if (!run || !phase) return null;
  return { key: `${run.id}/${phase.agent}`, run, phase };
}

function renderOutputHeader() {
  const target = logTarget();
  const label = target
    ? [target.run.id, target.phase.agent, target.phase.model].filter(Boolean).join(" · ")
    : "";
  if (dom.outputSource.textContent !== label) dom.outputSource.textContent = label;
  dom.terminal.dataset.running = String(target?.phase.status === "running");
}

// Which agent's raw log the Logs tab shows. The steps pick it too.
function renderLogAgents() {
  const run = selectedRun();
  const phases = run ? run.phases.filter((p) => p.agent) : [];
  const active = logPhase(run)?.key ?? null;
  renderInto(dom.logAgents, JSON.stringify([run?.id, phases.map((p) => [p.key, p.agent, p.status]), active]), () =>
    phases.map((phase) =>
      h(
        "button",
        {
          class: "log-agent",
          type: "button",
          "aria-pressed": String(phase.key === active),
          dataset: { focusKey: `log-agent:${phase.key}`, status: phase.status },
          onclick: () => {
            state.pinnedPhaseKey = phase.key;
            render();
            syncLog();
          },
        },
        statusDot(phase.status),
        phase.label,
      ),
    ),
  );
}

function classifyLine(line) {
  if (/^--- .* ---$/.test(line)) return "marker";
  if (/^[A-Z][A-Za-z]*\(/.test(line)) return "tool";
  if (/FATAL|ERROR|^BLOCKED/.test(line)) return "error";
  if (/^\s/.test(line) || /^(Iteration \d|Setting up|Expanding shell|Agent (started|stopped))/.test(line)) {
    return "system";
  }
  return "prose";
}

function renderLine(line) {
  const kind = line === "" ? "blank" : classifyLine(line);
  const el = h("div", { class: "line", dataset: { kind } });
  if (kind === "tool") {
    const open = line.indexOf("(");
    el.append(
      h("span", { class: "line-prompt", "aria-hidden": "true" }, ">"),
      h("span", { class: "line-text" }, h("span", { class: "line-tool" }, line.slice(0, open)), line.slice(open)),
    );
  } else if (kind === "marker") {
    el.append(h("span", { class: "line-text" }, line.replace(/^--- | ---$/g, "")));
  } else {
    el.append(
      h("span", { class: "line-prompt", "aria-hidden": "true" }, kind === "blank" ? "" : ">"),
      h("span", { class: "line-text" }, line),
    );
  }
  return el;
}

function terminalNote(title, body) {
  return h("div", { class: "terminal-note" }, h("p", { class: "terminal-note-title" }, title), body ? h("p", null, body) : null);
}

let renderedLog = { key: null, status: null, lines: [] };

function renderTerminal() {
  const { key, status, text: logText } = state.log;
  const terminal = dom.terminal;

  if (status !== "ok") {
    const signature = `${key}|${status}`;
    if (renderedLog.signature === signature) return;
    renderedLog = { key, status, lines: [], signature };
    let note;
    if (state.runs === null || key === null) {
      note = state.runs?.length
        ? terminalNote("No agent log for this run", "Setup and PR steps run on the host and do not write one.")
        : terminalNote("Waiting for runs");
    } else if (status === "missing") {
      note = terminalNote("No log yet", "It appears here when the agent starts.");
    } else if (status === "error") {
      note = terminalNote("Could not load the log", "Trying again in a moment.");
    } else {
      note = terminalNote("Loading log");
    }
    terminal.replaceChildren(note);
    return;
  }

  // Trailing newline would render as a phantom empty last line.
  const lines = logText.replace(/^\n+/, "").replace(/\n$/, "").split("\n");
  let old = renderedLog.key === key && renderedLog.status === "ok" ? renderedLog.lines : null;
  let nodes = old ? [...terminal.querySelectorAll(":scope > .line")] : [];
  if (old && nodes.length !== old.length) old = null;

  // Past 64 KB the server sends a sliding tail, so the top of the text moves
  // on every poll. Drop the lines that fell off instead of rebuilding, or
  // text selection and a scrolled up position would reset every 2 s.
  if (old && old[0] !== lines[0]) {
    const dropped = slideOffset(old, lines);
    if (dropped > 0) {
      const heightBefore = terminal.scrollHeight;
      for (const node of nodes.slice(0, dropped)) node.remove();
      const head = renderLine(lines[0]);
      nodes[dropped].replaceWith(head);
      nodes = [head, ...nodes.slice(dropped + 1)];
      old = [lines[0], ...old.slice(dropped + 1)];
      if (!state.stickToBottom) terminal.scrollTop -= heightBefore - terminal.scrollHeight;
    } else {
      old = null;
    }
  }

  // A growing log only appends: keep the nodes already on screen. The last
  // old line may have been cut mid write, so that one is always redone.
  let from = -1;
  if (old && old.length <= lines.length) {
    from = old.length - 1;
    for (let i = 0; i < from; i += 1) {
      if (old[i] !== lines[i]) {
        from = -1;
        break;
      }
    }
  }

  if (from >= 0 && old.length === lines.length && old[from] === lines[from]) {
    renderedLog.lines = lines;
    pinLog();
    return; // nothing new
  }

  if (from < 0) {
    terminal.replaceChildren(...lines.map(renderLine));
  } else {
    for (const node of nodes.slice(from)) node.remove();
    terminal.querySelector(":scope > .cursor")?.remove();
    terminal.append(...lines.slice(from).map(renderLine));
  }
  if (!terminal.querySelector(":scope > .cursor")) {
    terminal.append(h("div", { class: "cursor", "aria-hidden": "true" }));
  }
  renderedLog = { key, status, lines, signature: null };
  pinLog();
}

// How many old lines fell off the top of a sliding tail, or 0 when the new
// text is not a later window of the old one. The new first line is usually
// cut mid line, so it only has to match the end of an old line.
function slideOffset(old, lines) {
  for (let k = 1; k < old.length - 1; k += 1) {
    if (old.length - k > lines.length || !old[k].endsWith(lines[0])) continue;
    let aligned = true;
    for (let i = k + 1; i < old.length - 1; i += 1) {
      if (old[i] !== lines[i - k]) {
        aligned = false;
        break;
      }
    }
    if (aligned) return k;
  }
  return 0;
}

// A hidden view has no scroll height, so the pin is redone when it shows.
function pinLog() {
  if (state.stickToBottom) dom.terminal.scrollTop = dom.terminal.scrollHeight;
}

function setStick(stick) {
  state.stickToBottom = stick;
  dom.jump.hidden = stick || state.log.status !== "ok";
}

dom.terminal.addEventListener("scroll", () => {
  const { scrollHeight, scrollTop, clientHeight } = dom.terminal;
  setStick(scrollHeight - scrollTop - clientHeight < STICK_SLACK_PX);
});

dom.jump.addEventListener("click", () => {
  dom.terminal.scrollTop = dom.terminal.scrollHeight;
  setStick(true);
  dom.terminal.focus({ preventScroll: true });
});

// ---------- network ----------

async function request(url) {
  return fetch(url, { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

let runsBusy = false;
let runsStale = false;
let capabilitiesLoaded = false;
let capabilitiesBusy = false;

// An older server sends no list; the dialog then offers no model choice.
function modelList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m) => ({ id: text(m?.id), label: text(m?.label), short: text(m?.short) }))
    .filter((m) => m.id && m.label && m.short);
}

// Decides whether the New run button shows. The POST is the real gate.
async function loadCapabilities() {
  if (capabilitiesBusy) return;
  capabilitiesBusy = true;
  try {
    const res = await request("/api/capabilities");
    if (!res.ok) throw new Error(`capabilities ${res.status}`);
    const body = await res.json();
    state.canStartRuns = body?.canStartRuns === true;
    if (body?.project && text(body.project.name)) {
      state.project = body.project;
      document.getElementById("project-name").textContent = body.project.name;
      document.getElementById("project").hidden = false;
    }
    const caps = {
      canStartRuns: state.canStartRuns,
      linearConfigured: body?.linearConfigured === true,
      maxAgents: Number.isInteger(body?.maxAgents) && body.maxAgents > 0 ? body.maxAgents : 1,
      models: modelList(body?.models),
    };
    newRun.setCapabilities(caps);
    workflows.setCapabilities(caps);
    settings.setCapabilities(caps);
    checkerSettings.setCapabilities(caps);
    alerts.setCapabilities(caps);
    settings.load();
    capabilitiesLoaded = true;
  } catch {
    // The button stays as it was; the next runs poll tries again.
  } finally {
    capabilitiesBusy = false;
  }
}

async function pollRuns() {
  if (runsBusy) {
    // The answer in flight may predate a run that was just started.
    runsStale = true;
    return;
  }
  runsBusy = true;
  if (!capabilitiesLoaded) loadCapabilities();
  try {
    const res = await request("/api/runs");
    if (await pairing.seen(res)) throw new Error("not paired");
    if (!res.ok) throw new Error(`runs ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error("runs: not a list");
    applyRuns(body.map(normalizeRun).filter(Boolean).map(withOpenedPr).map(withAsked));
    state.online = true;
    state.lastOkAt = Date.now();
  } catch {
    // Keep the last good data on screen; only the indicator changes.
    state.online = false;
    state.failedOnce = true;
  } finally {
    runsBusy = false;
  }
  render();
  syncLog();
  if (runsStale) {
    runsStale = false;
    pollRuns();
  }
}

function withOpenedPr(run) {
  const opened = state.openedPrs[run.id];
  return opened && !run.prUrl ? { ...run, prUrl: opened } : run;
}

// Until the run file catches up, a sent request already reads as queued, so
// the page follows the new attempt at once.
function withAsked(run) {
  const asked = state.asked[run.id];
  if (!asked) return run;
  if (run.iteration >= asked.iteration || Date.now() > asked.until) {
    const { [run.id]: _done, ...rest } = state.asked;
    state.asked = rest;
    return run;
  }
  // The attempt that just ended and the request that started the next one,
  // as the server will list them.
  const history = run.history.some((a) => a.iteration === run.iteration)
    ? run.history
    : [...run.history, { iteration: run.iteration, status: run.status, outcome: run.outcome, finishedAt: run.finishedAt }];
  const feedback = run.feedback.some((f) => f.iteration === asked.iteration)
    ? run.feedback
    : [...run.feedback, { at: asked.at, text: asked.text, iteration: asked.iteration }];
  return { ...run, status: "queued", outcome: null, finishedAt: null, iteration: asked.iteration, history, feedback };
}

function onAsked(id, iteration, requestText) {
  const asked = { iteration, text: requestText, at: new Date().toISOString(), until: Date.now() + STARTED_RUN_WAIT_MS };
  state.asked = { ...state.asked, [id]: asked };
  if (state.runs) state.runs = state.runs.map((run) => (run.id === id ? withAsked(run) : run));
  // Only a run still on screen is held there; the user may have moved on.
  if (state.selectedRunId === id) {
    state.startedRun = null;
    state.userPickedRun = true;
  }
  render();
  pollRuns();
}

function applyRuns(runs) {
  const previous = state.runs;
  state.runs = runs;

  // A sent Stop is done once the run file no longer says running.
  for (const id of Object.keys(state.stopActions)) {
    if (runs.find((run) => run.id === id)?.status !== "running") {
      const { [id]: _gone, ...rest } = state.stopActions;
      state.stopActions = rest;
    }
  }

  if (previous) {
    const before = new Map(previous.map((run) => [run.id, run.status]));
    const changes = [];
    for (const run of runs) {
      const was = before.get(run.id);
      if (was === undefined) changes.push(`${run.id} ${RUN_STATUS_LABEL[run.status].toLowerCase()}`);
      else if (was !== run.status) changes.push(`${run.id} is now ${RUN_STATUS_LABEL[run.status].toLowerCase()}`);
    }
    if (changes.length) dom.announcer.textContent = changes.join(". ");
  }

  const started = state.startedRun;
  if (started) {
    if (runs.some((run) => run.id === started.id)) {
      state.selectedRunId = started.id;
      state.userPickedRun = true;
      state.pinnedPhaseKey = null;
      state.startedRun = null;
    } else if (Date.now() > started.until) {
      // Never listed (fixture mode, or the run file was removed): let go.
      state.startedRun = null;
    }
  }

  const listed = runs.some((run) => run.id === state.selectedRunId);
  if (!listed) state.userPickedRun = false;
  // Another run must never take the place of a conversation on screen: the
  // next words would go to the wrong lead.
  const talking = listed && state.view === "orchestration" && body.leadPanel() !== null;
  if (!state.userPickedRun && !talking) {
    const next = defaultRun(runs)?.id ?? null;
    if (next !== state.selectedRunId) {
      state.selectedRunId = next;
      state.pinnedPhaseKey = null;
    }
  }
}

let logRequestId = 0;
let logBusyKey = null;

// Point the terminal at the current target, resetting it when that changes.
function syncLog() {
  const target = logTarget();
  const key = target?.key ?? null;
  if (state.log.key !== key) {
    state.log = { key, status: key ? "loading" : "idle", text: "" };
    logBusyKey = null;
    setStick(true);
    renderTerminal();
    if (key) pollLog();
  } else {
    renderTerminal();
  }
}

async function pollLog() {
  const target = logTarget();
  if (!target || logBusyKey === target.key) return;
  const { key } = target;
  logBusyKey = key;
  const requestId = (logRequestId += 1);
  let next;
  try {
    const res = await request(`/api/runs/${encodeURIComponent(target.run.id)}/logs/${encodeURIComponent(target.phase.agent)}`);
    if (res.status === 404) next = { status: "missing", text: "" };
    else if (!res.ok) throw new Error(`log ${res.status}`);
    else next = { status: "ok", text: await res.text() };
  } catch {
    next = null;
  }
  if (logBusyKey === key) logBusyKey = null;
  // The user moved to another log while this one was in flight.
  if (requestId !== logRequestId || state.log.key !== key) return;
  if (next) state.log = { key, ...next };
  // A failed poll keeps what is already shown; only a first load errors.
  else if (state.log.status === "loading") state.log = { key, status: "error", text: "" };
  renderTerminal();
  dom.jump.hidden = state.stickToBottom || state.log.status !== "ok";
}

// ---------- interaction ----------

function selectRun(id) {
  // A manual pick wins over a just started run that is not listed yet.
  state.startedRun = null;
  if (state.selectedRunId !== id) state.pinnedPhaseKey = null;
  state.selectedRunId = id;
  state.userPickedRun = true;
  render();
  syncLog();
}

// A step opens what its agent did: the feed when the run has one, else the
// raw log of that agent.
function selectPhase(key) {
  state.pinnedPhaseKey = key;
  const phase = selectedRun()?.phases.find((p) => p.key === key);
  render();
  syncLog();
  if (!body.revealPhase(key, phase?.round ?? 1)) body.showTab("logs");
}

function openRun(id, phaseKey) {
  state.startedRun = null;
  state.selectedRunId = id;
  state.userPickedRun = true;
  state.pinnedPhaseKey = phaseKey;
  location.hash = "orchestration";
  // The hash may already be #orchestration, so do not rely on hashchange.
  applyHash();
  dom.main.focus({ preventScroll: true });
}

function applyHash() {
  const [view, target] = location.hash.replace(/^#/, "").split("/");
  state.view = VIEWS.includes(view) ? view : "chat";
  render();
  if (state.view === "chat") chat.show(target);
  if (state.view === "workflows") workflows.show(target);
  else workflows.hide();
  // Another tab or device may have saved or removed a key.
  if (state.view === "settings" && state.canStartRuns) void checkers.load();
  syncLog();
  if (state.view === "orchestration") pinLog();
}

// The new run is selected as soon as a poll lists it; it may take a moment
// for the server to write the run file.
function onRunStarted(id) {
  state.startedRun = { id, until: Date.now() + STARTED_RUN_WAIT_MS };
  dom.announcer.textContent = `Started ${id}`;
  if (location.hash !== "#orchestration") location.hash = "orchestration";
  applyHash();
  pollRuns();
}

const body = setupRunBody({
  getRun: selectedRun,
  onAsked,
  onTabShown: (key) => {
    if (key === "logs") pinLog();
    syncLead();
  },
  leadBadge: (id) => chat.leadBadge(id),
  announce: (message) => {
    dom.announcer.textContent = message;
  },
});

const chat = setupChat({
  getRun: (id) => state.runs?.find((run) => run.id === id) ?? null,
  openRun: (id) => openRun(id),
  announce: (message) => {
    dom.announcer.textContent = message;
  },
});

const runners = setupRunners({ emptyState, skeletonRows, unreachable: listUnreachable });

const pairing = setupPairing({ emptyState });

const workflows = setupWorkflows({
  announce: (message) => {
    dom.announcer.textContent = message;
  },
});
// Another tab or device may have changed them.
window.addEventListener("focus", () => state.canStartRuns && void library.load());
// A key saved in another tab makes a waiting check step usable.
window.addEventListener("focus", () => state.canStartRuns && (state.view === "workflows" || state.view === "settings") && void checkers.load());

const settings = setupSettings({
  announce: (message) => {
    dom.announcer.textContent = message;
  },
  onChange: (next) => {
    state.autoPr = next.autoPr;
    render();
  },
});

const checkerSettings = setupCheckerSettings({
  announce: (message) => {
    dom.announcer.textContent = message;
  },
});

const alerts = setupAlerts({
  announce: (message) => {
    dom.announcer.textContent = message;
  },
});
// The run body ignores a tab name it does not know.
const openRunTab = (id, tab) => {
  if (tab) body.openTab(id, tab);
  openRun(id);
};
alerts.onOpenRun(openRunTab);

const newRun = setupNewRun({
  h,
  icon,
  idChip,
  modelBadge,
  timeLabel,
  safeUrl,
  text,
  getRuns: () => state.runs,
  onStarted: onRunStarted,
});

window.addEventListener("hashchange", applyHash);
setupAutoHideHeader();

// A tapped alert opens /?run=ABC-123. The parameter is dropped afterwards so a
// reload does not keep forcing that run.
{
  const params = new URLSearchParams(location.search);
  const runId = params.get("run");
  if (runId && /^[A-Z][A-Z0-9]{0,9}-\d+$/.test(runId)) {
    history.replaceState(null, "", `${location.pathname}#orchestration`);
    openRunTab(runId, params.get("tab"));
  }
}

// "#main" is not a view: following the link would reset the view.
document.querySelector(".skip-link").addEventListener("click", (event) => {
  event.preventDefault();
  dom.main.focus();
});

for (const holder of document.querySelectorAll("[data-icon]")) holder.append(icon(holder.dataset.icon));

// ---------- polling, only while the tab is visible ----------

let timers = [];

function startPolling() {
  if (timers.length) return;
  // Asked again each time the tab comes back: the server may have restarted
  // with a new key or allow list.
  loadCapabilities();
  pollRuns();
  pollLog();
  body.poll();
  runners.poll();
  timers = [
    setInterval(pollRuns, RUNS_POLL_MS),
    setInterval(pollLog, LOG_POLL_MS),
    setInterval(body.poll, LOG_POLL_MS),
    setInterval(runners.poll, RUNNERS_POLL_MS),
    setInterval(tickTimes, 1000),
    setInterval(settings.load, SETTINGS_POLL_MS),
  ];
}

function stopPolling() {
  for (const timer of timers) clearInterval(timer);
  timers = [];
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopPolling();
  else {
    tickTimes();
    startPolling();
  }
});

// A new width changes which summaries the clamp cuts.
window.addEventListener("resize", () => {
  syncSummaryToggles();
  syncLoop();
});

applyHash();
if (!document.hidden) startPolling();
