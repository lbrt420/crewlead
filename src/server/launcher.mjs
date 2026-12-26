// Starting agent runs from the dashboard: Linear lookups and the run launch.
//
// Secrets stay on the host. LINEAR_API_KEY is read by this server only; the
// sandbox gets the issue as plain text in <dataDir>/issues/<ID>.md.

import { execFile } from "node:child_process";
import { readdir, readFile, rename, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LOCAL_PREFIX, baseRef, branchFor, config, configDir, dataDir, issueIdRe, toolDir } from "../config.mjs";
import { MODELS } from "../models.mjs";
import { roundsOf } from "../../public/workflow-rules.js";
import { initialPhases, openOf, scopeOf, stepsToSkip, wasBuilt } from "../pipeline.mjs";
import { FULL_FEATURE, WorkflowStore } from "../workflows.mjs";
import { readSettings } from "../settings.mjs";
import { retireRunClone, sweepClones } from "../lib/run-clone.mjs";
import { removeBuildCache } from "../lib/app-build.mts";
import { reportLines, sweepAged, sweepDocker } from "../lib/cleanup.mts";

const exec = promisify(execFile);

const LINEAR_URL = "https://api.linear.app/graphql";
const TEAM_KEY = config.issuePrefix;
const TMUX_SESSION = "crewlead";

export class LaunchError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function linear(query, variables) {
  const key = process.env.LINEAR_API_KEY;
  if (!key) throw new LaunchError(503, "linear_not_configured", "LINEAR_API_KEY is not set on the server");
  const res = await fetch(LINEAR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: key },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new LaunchError(502, "linear_unreachable", "Could not reach Linear");
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors?.length) {
    const auth = res.status === 401 || res.status === 403;
    if (body.errors?.some((e) => /^Entity not found: Issue/.test(e.message))) {
      throw new LaunchError(404, "issue_not_found", "The issue was not found in Linear");
    }
    throw new LaunchError(
      auth ? 503 : 502,
      auth ? "linear_auth" : "linear_error",
      auth ? "Linear rejected the API key" : "Linear returned an error",
    );
  }
  return body.data;
}

const ISSUE_FIELDS = `
  identifier title url priorityLabel updatedAt
  state { name type }
  labels { nodes { name } }
`;

const toSummary = (n) => ({
  id: n.identifier,
  title: n.title,
  url: n.url,
  status: n.state?.name ?? null,
  priority: n.priorityLabel ?? null,
  labels: (n.labels?.nodes ?? []).map((l) => l.name),
  updatedAt: n.updatedAt,
});

// Open issues, newest first. `q` matches the title or an issue number.
export async function listLinearIssues({ q = "", readyOnly = false } = {}) {
  const filter = {
    team: { key: { eq: TEAM_KEY } },
    // In Progress issues are left out: someone is already on them.
    state: { type: { in: ["backlog", "unstarted"] } },
  };
  if (readyOnly) filter.labels = { some: { name: { eqIgnoreCase: "ready-for-agent" } } };
  const term = q.trim().slice(0, 100);
  if (term) {
    const num = Number(term.replace(/^[a-z][a-z0-9]*-/i, ""));
    filter.or = [
      { title: { containsIgnoreCase: term } },
      ...(Number.isInteger(num) && num > 0 ? [{ number: { eq: num } }] : []),
    ];
  }
  const data = await linear(
    `query($filter: IssueFilter) {
      issues(filter: $filter, first: 250, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } }
    }`,
    { filter },
  );
  return data.issues.nodes.map(toSummary);
}

// Some teams end every issue with steps for people (local paths, "mark In
// Progress"). They are wrong inside a sandbox, so everything from the
// configured marker on is cut.
function stripHumanWorkflow(description) {
  const cut = config.humanOnlyMarker ? description.toLowerCase().indexOf(config.humanOnlyMarker.toLowerCase()) : -1;
  return (cut === -1 ? description : description.slice(0, cut)).trim();
}

async function fetchIssueMarkdown(issueId) {
  const data = await linear(
    `query($id: String!) { issue(id: $id) { identifier title description url trashed } }`,
    { id: issueId },
  );
  const issue = data.issue;
  if (!issue || issue.trashed) throw new LaunchError(404, "issue_not_found", `${issueId} was not found in Linear`);
  const body = stripHumanWorkflow(issue.description ?? "");
  return {
    title: issue.title,
    markdown: `# ${issue.identifier} ${issue.title}\n\n${body}\n\nLinear: ${issue.url}\n`,
  };
}

/**
 * Files an issue in the team's default status, with the label named like the
 * scope when the team has one. `id` is ours, so asking twice never files twice.
 */
export async function createLinearIssue({ id, title, description, scope }) {
  const found = await linear(
    `query($team: String!, $label: String!) { teams(filter: { key: { eq: $team } }) { nodes { id labels(filter: { name: { eqIgnoreCase: $label } }) { nodes { id } } } } }`,
    { team: TEAM_KEY, label: scope },
  );
  const team = found.teams.nodes[0];
  if (!team) throw new LaunchError(502, "linear_team", `Linear has no team ${TEAM_KEY}`);
  const input = { id, teamId: team.id, title, description, labelIds: team.labels.nodes.map((l) => l.id) };
  let issue;
  try {
    issue = (await linear(`mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { identifier url } } }`, { input })).issueCreate.issue;
  } catch (err) {
    // An earlier try may have filed it and only its answer got lost.
    issue = (await linear(`query($id: String!) { issue(id: $id) { identifier url } }`, { id }).catch(() => null))?.issue;
    if (!issue) throw err;
  }
  return { id: issue.identifier, url: issue.url };
}

const QUEUED_GRACE_MS = 2 * 60_000;
const NO_PID_GRACE_MS = 6 * 60 * 60_000;

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// A run file only says what the agent last wrote. A process killed by OOM,
// a closed window or a reboot never writes "failed", so liveness is checked
// here instead of trusting the status.
export function effectiveRun(run, now = Date.now()) {
  const age = now - Date.parse(run.startedAt ?? "");
  let dead = false;
  if (run.status === "queued") dead = !(age < QUEUED_GRACE_MS);
  else if (run.status === "running") {
    dead = typeof run.pid === "number" ? !pidAlive(run.pid) : !(age < NO_PID_GRACE_MS);
  }
  if (!dead) return run;
  return {
    ...run,
    status: "failed",
    error: run.error ?? "The agent process stopped without reporting a result",
    phases: (run.phases ?? []).map((p) =>
      p.status === "running" ? { ...p, status: "failed" } : p,
    ),
  };
}

async function readRuns(runsDir) {
  const files = await readdir(runsDir).catch(() => []);
  const runs = [];
  for (const f of files.filter((x) => x.endsWith(".json"))) {
    try {
      runs.push(JSON.parse(await readFile(path.join(runsDir, f), "utf8")));
    } catch {
      // Half written file; the per issue check below still reads it again.
    }
  }
  return runs;
}

async function branchExists(repoRoot, branch) {
  try {
    await exec("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

// "done" is written before the run's process has closed its sandbox, fetched
// its branch out of the clone and pushed any auto PR.
async function stillFinishing(run) {
  if (typeof run?.pid !== "number" || !pidAlive(run.pid)) return false;
  const cmdline = await readFile(`/proc/${run.pid}/cmdline`, "utf8").catch(() => "");
  const args = cmdline.split("\0");
  return args.some((a) => a.endsWith("main.mts")) && args.includes(run.id);
}

const linkedPaths = () => config.sandbox.linkedPaths ?? [];

// The per issue package cache of the phone build goes with a leftover clone:
// a run that died mid build may have left half written packages in it.
async function dropBuildCache(issueId) {
  if (!config.phone) return;
  await removeBuildCache(issueId).catch((err) => console.error(`cleanup: build cache of ${issueId} not removed: ${err?.message ?? err}`));
}

// A run that was stopped or died leaves its clone behind, maybe with commits
// the repo does not have yet. They are fetched out before anything looks at
// the branch, and the clone goes: the next attempt gets a new one.
async function retireLeftoverClone(repoRoot, issueId) {
  const left = await retireRunClone({ repoRoot, dataDir, issueId, linkedPaths: linkedPaths() });
  if (left.action === "kept") {
    throw new LaunchError(409, "clone_stuck", `The working copy of the last attempt could not be cleared: ${left.reason} Fix that, or delete ${path.join(dataDir, "clones", issueId)} to drop its unsaved commits.`);
  }
  if (left.action === "removed") await dropBuildCache(issueId);
}

/** The ids of the runs that are queued, running or still closing down. */
export async function liveRunIds(runsDir) {
  const live = new Set();
  for (const run of await readRuns(runsDir)) {
    const now = effectiveRun(run);
    if (now.status === "running" || now.status === "queued" || (await stillFinishing(run))) live.add(run.id);
  }
  return live;
}

/**
 * Clears the clones of runs that are no longer alive, saving their commits
 * first. Returns one line per clone: { id, action: "removed" | "kept", reason }.
 */
export function sweepRunClones({ repoRoot, runsDir, force = false }) {
  return withRunLock(async () => {
    // Asked again for every clone: retiring one takes a while, and a run
    // that started meanwhile must keep the clone it just made.
    const results = await sweepClones({ repoRoot, dataDir, isLive: async (id) => (await liveRunIds(runsDir)).has(id), linkedPaths: linkedPaths(), force });
    for (const r of results) if (r.action === "removed") await dropBuildCache(r.id);
    return results;
  });
}

/**
 * Everything dead runs left behind, in one go: clones (commits saved first),
 * gateways, build containers, databases, networks and labelled volumes. With
 * "sandbox.cleanupDays" also old build caches and walkthrough work files.
 * For server start and before each run. Never throws: a cleanup problem must
 * not stop a run. Returns the lines to log.
 */
export async function sweepLeftovers({ repoRoot, runsDir }) {
  const lines = [];
  try {
    const clones = await sweepRunClones({ repoRoot, runsDir });
    const ids = [...(await liveRunIds(runsDir))];
    for (const c of clones) {
      if (c.action === "removed") lines.push(`removed the clone of ${c.id} (${c.reason})`);
      else if (c.reason !== "its run is alive") lines.push(`kept the clone of ${c.id}: ${c.reason}`);
    }
    const docker = await sweepDocker({ live: ids, issueIdRe });
    const aged = await sweepAged({ days: config.sandbox.cleanupDays, live: ids, dataDir, issueIdRe });
    lines.push(...reportLines(docker, aged));
  } catch (err) {
    lines.push(`could not finish: ${err?.message ?? err}`);
  }
  return lines;
}

// One launch at a time inside this process, so two quick clicks cannot both
// pass the capacity check before either writes its queued file.
let launching = Promise.resolve();

// Run file writes from the merge watcher queue behind launches, so a new
// attempt written by continueRun is never overwritten by an old run.
export function withRunLock(fn) {
  const next = launching.then(fn);
  launching = next.catch(() => {});
  return next;
}

export function startRun(opts) {
  const next = launching.then(() => doStartRun(opts));
  launching = next.catch(() => {});
  return next;
}

async function nextLocalId(repoRoot, runsDir, issuesDir) {
  const names = [...(await readdir(runsDir).catch(() => [])), ...(await readdir(issuesDir).catch(() => []))];
  const re = new RegExp(`^${LOCAL_PREFIX}-(\\d+)\\.`);
  let n = Math.max(0, ...names.map((f) => Number(re.exec(f)?.[1] ?? 0))) + 1;
  while (await branchExists(repoRoot, branchFor(`${LOCAL_PREFIX}-${n}`))) n++;
  return `${LOCAL_PREFIX}-${n}`;
}

// `brief` is the plan agreed in a chat. Without an issueId it is the whole
// task; with one it is added to the issue's own text, unless `briefOnly` says
// the issue was just filed from that same brief.
async function doStartRun({ issueId, brief = null, briefOnly = false, title: briefTitle = null, scope = null, workflowId = null, repoRoot, runsDir, issuesDir }) {
  issueId ??= await nextLocalId(repoRoot, runsDir, issuesDir);
  const workflow = await new WorkflowStore(dataDir).find(workflowId);

  const active = (await readRuns(runsDir)).map((r) => effectiveRun(r)).filter(
    (r) => r.status === "running" || r.status === "queued",
  );
  if (active.some((r) => r.id === issueId)) {
    throw new LaunchError(409, "already_running", `${issueId} is already running`);
  }
  // Read per launch: a change on the Settings page counts for the next run.
  const { maxAgents } = await readSettings(path.dirname(runsDir));
  if (active.length >= maxAgents) {
    throw new LaunchError(409, "at_capacity", `${active.length} of ${maxAgents} agents busy. Raise the limit in Settings or wait.`);
  }
  const branch = branchFor(issueId);
  const earlier = await readFile(path.join(runsDir, `${issueId}.json`), "utf8").then((text) => JSON.parse(text)).catch(() => null);
  if (await stillFinishing(earlier)) {
    throw new LaunchError(409, "still_finishing", `${issueId} is still closing its sandbox. Try again in a minute.`);
  }
  await retireLeftoverClone(repoRoot, issueId);
  // A rerun would stack new commits on an old attempt; a human decides.
  if (await branchExists(repoRoot, branch)) {
    throw new LaunchError(409, "branch_exists", `Branch ${branch} already exists. Delete it to rerun.`);
  }

  const issue = briefOnly || issueId.startsWith(`${LOCAL_PREFIX}-`) ? null : await fetchIssueMarkdown(issueId);
  // The agreed title carries the scope tag the later steps read.
  const title = briefTitle ?? issue.title;
  const markdown = !brief
    ? issue.markdown
    : `# ${issueId} ${title}\n\n## Agreed with the owner (this wins over the issue text)\n\n${brief}\n${issue ? `\n## The issue\n\n${issue.markdown.replace(/^# .*\n/, "")}` : ""}`;
  await mkdir(issuesDir, { recursive: true });
  await writeFile(path.join(issuesDir, `${issueId}.md`), markdown);

  const run = {
    id: issueId,
    title,
    scope: scope ?? scopeOf(title),
    branch,
    base: baseRef,
    // Set by the run when it makes its clone.
    baseSha: null,
    status: "queued",
    outcome: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    round: 1,
    maxRounds: roundsOf(workflow),
    plan: null,
    workflow,
    rounds: [],
    phases: initialPhases(workflow),
    commits: [],
    files: [],
    prUrl: null,
    prError: null,
    artifactUrl: null,
    error: null,
  };
  await mkdir(runsDir, { recursive: true });
  const file = path.join(runsDir, `${issueId}.json`);
  await writeFile(`${file}.launch.tmp`, JSON.stringify(run, null, 2));
  await rename(`${file}.launch.tmp`, file);

  try {
    await launchInTmux(issueId, "--from-run");
  } catch (err) {
    run.status = "failed";
    run.finishedAt = new Date().toISOString();
    run.error = "Could not start the agent process";
    await writeFile(file, JSON.stringify(run, null, 2));
    throw new LaunchError(500, "launch_failed", run.error);
  }
  return run;
}

// Each run gets its own tmux window so it can be watched over SSH with
// `tmux attach -t crewlead`. The window stays open after exit to read errors.
async function launchInTmux(issueId, flag) {
  const hasSession = await exec("tmux", ["has-session", "-t", TMUX_SESSION]).then(
    () => true,
    () => false,
  );
  if (!hasSession) {
    await exec("tmux", ["new-session", "-d", "-s", TMUX_SESSION, "-c", toolDir]);
  }
  // Safe to put in a shell string: issueId matched issueIdRe and the flag is
  // a constant. The workflow travels in the run file.
  const cmd = `npm run agent -- ${issueId} ${flag}; echo; echo "Run ended. Press Enter to close."; read _`;
  await exec("tmux", ["new-window", "-d", "-t", `${TMUX_SESSION}:`, "-n", issueId, "-c", toolDir, "-e", `CREWLEAD_HOME=${configDir}`, cmd]);
}


const FINISHED = new Set(["done", "failed", "blocked", "stopped"]);
export const FEEDBACK_MAX = 4000;

// A change request from the owner: the same issue continues on its branch,
// with the earlier commits, plan and report as the starting point. The workflow
// is the one the run used. `steps` names the ones this attempt needs, picked by
// the lead; without it only a plan that is there already is left out.
export function continueRun(opts) {
  const next = launching.then(() => doContinueRun(opts));
  launching = next.catch(() => {});
  return next;
}

// Runs from before workflows: the full feature, with the models they used.
// Their phases keep only the short model name ("opus").
function workflowFromPhases(phases) {
  const steps = FULL_FEATURE.steps.map((s) => {
    const short = phases.find((p) => p.key === s.kind)?.model;
    return { ...s, model: MODELS.find((m) => m.short === short)?.id ?? s.model };
  });
  return { ...FULL_FEATURE, steps };
}

async function doContinueRun({ issueId, text, steps = null, repoRoot, runsDir, ship = null }) {
  const file = path.join(runsDir, `${issueId}.json`);
  let prev;
  try {
    prev = effectiveRun(JSON.parse(await readFile(file, "utf8")));
  } catch {
    throw new LaunchError(404, "run_not_found", `No run for ${issueId}`);
  }
  if (!FINISHED.has(prev.status)) {
    throw new LaunchError(409, "already_running", `${issueId} is still running`);
  }
  // "done" is written before the old process closes its sandbox, its Mongo
  // and Redis (same names as the next attempt's) and any auto PR push.
  if (await stillFinishing(prev)) {
    throw new LaunchError(409, "still_finishing", `${issueId} is still closing its sandbox. Try again in a minute.`);
  }
  await retireLeftoverClone(repoRoot, issueId);
  if (!(await branchExists(repoRoot, prev.branch))) {
    throw new LaunchError(404, "branch_missing", `Branch ${prev.branch} no longer exists`);
  }
  if (!(await stat(path.join(dataDir, "issues", `${issueId}.md`)).catch(() => null))) {
    throw new LaunchError(404, "issue_missing", `The issue text for ${issueId} is gone`);
  }
  const active = (await readRuns(runsDir)).map((r) => effectiveRun(r)).filter(
    (r) => r.status === "running" || r.status === "queued",
  );
  const { maxAgents } = await readSettings(path.dirname(runsDir));
  if (active.length >= maxAgents) {
    throw new LaunchError(409, "at_capacity", `${active.length} of ${maxAgents} agents busy. Raise the limit in Settings or wait.`);
  }

  const workflow = prev.workflow ?? workflowFromPhases(prev.phases ?? []);
  const iteration = (prev.iteration ?? 1) + 1;
  const history = [
    ...(prev.history ?? []),
    {
      iteration: prev.iteration ?? 1,
      status: prev.status,
      outcome: prev.outcome ?? null,
      finishedAt: prev.finishedAt ?? null,
      prUrl: prev.prUrl ?? null,
    },
  ];
  let skip;
  try {
    skip = stepsToSkip(workflow, steps, { built: wasBuilt({ commits: prev.commits, history }), plan: prev.plan });
  } catch (err) {
    throw new LaunchError(400, "bad_steps", err.message);
  }
  const at = new Date().toISOString();
  const run = {
    id: issueId,
    title: prev.title,
    scope: prev.scope,
    branch: prev.branch,
    base: prev.base ?? baseRef,
    // Until the new attempt records its own, the last one's still describes the branch.
    baseSha: prev.baseSha ?? null,
    status: "queued",
    outcome: null,
    startedAt: at,
    finishedAt: null,
    round: 1,
    maxRounds: roundsOf(workflow, skip),
    // The walkthrough takes its checks from the plan, so a skipped one stays.
    plan: workflow.steps.some((s) => s.kind === "plan") && !skip.includes("plan") ? null : (prev.plan ?? null),
    skip,
    open: openOf(prev),
    workflow,
    rounds: (prev.rounds ?? []).map((r) => ({ ...r, iteration: r.iteration ?? prev.iteration ?? 1 })),
    phases: initialPhases(workflow, skip),
    commits: prev.commits ?? [],
    files: prev.files ?? [],
    // An open PR is found again by branch when the new commits are pushed.
    prUrl: null,
    prError: null,
    // Without a new report the last one is still the page to read.
    artifactUrl: skip.includes("report") ? (prev.artifactUrl ?? null) : null,
    error: null,
    iteration,
    // Set by "Fix review comments": push the fixes and merge when the review bot
    // and CI are clean, without waiting for the owner.
    ship,
    merge: null,
    feedback: [...(prev.feedback ?? []), { at, text, iteration }],
    history,
  };
  await writeFile(`${file}.launch.tmp`, JSON.stringify(run, null, 2));
  await rename(`${file}.launch.tmp`, file);

  try {
    await launchInTmux(issueId, "--continue");
  } catch {
    run.status = "failed";
    run.finishedAt = new Date().toISOString();
    run.error = "Could not start the agent process";
    await writeFile(file, JSON.stringify(run, null, 2));
    throw new LaunchError(500, "launch_failed", run.error);
  }
  return run;
}

// Stop sends SIGTERM to the run process; its handler marks the run "stopped",
// closes the sandbox and removes the run's Mongo and Redis. The pid is checked
// against /proc first so a reused pid can never kill an unrelated process.
export async function stopRun({ issueId, runsDir }) {
  let run;
  try {
    run = JSON.parse(await readFile(path.join(runsDir, `${issueId}.json`), "utf8"));
  } catch {
    throw new LaunchError(404, "run_not_found", `No run for ${issueId}`);
  }
  if (run.status !== "running" || typeof run.pid !== "number" || !pidAlive(run.pid)) {
    throw new LaunchError(409, "not_running", `${issueId} is not running`);
  }
  const cmdline = await readFile(`/proc/${run.pid}/cmdline`, "utf8").catch(() => "");
  const args = cmdline.split("\0");
  if (!args.some((a) => a.endsWith("main.mts")) || !args.includes(issueId)) {
    throw new LaunchError(409, "not_running", "The run process is gone");
  }
  process.kill(run.pid, "SIGTERM");
  return { stopping: true };
}
