// One issue per run, in one Docker sandbox on branch agent/<issue-id> from the
// base branch, through the steps of its workflow (see flow.mts), then the PR.
//
// The sandbox works in a clone made for this run (see lib/run-clone.mts), never
// in the owner's repo. The host fetches the agent branch out of it.
//
// Usage:
//   npm run agent -- ABC-123
//   npm run agent -- ABC-123 --workflow="Quick fix"
//
// The dashboard writes the run file first and passes --from-run: the workflow
// is then the copy in that file.
//
// The issue text is read from <dataDir>/issues/ABC-123.md.
// The host writes that file; the sandbox never gets a tracker or GitHub token.
// Pushing and opening the PR stay on the host, after a human looks.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { namedSteps } from "../public/workflow-rules.js";
import { RunState, type PhaseKey, type Workflow } from "./run-state.mts";
import { BUILD_ALLOW_DEFAULT, baseRef, branchFor, config, configDir, configText, dataDir, hostPath, issueIdRe, sandboxEnv, toolDir } from "./config.mts";
import { runFlow } from "./flow.mts";
import { findModel } from "./models.mts";
import { scopeOf, wasBuilt } from "./pipeline.mts";
import { WorkflowStore } from "./workflows.mts";
import { heldBack, isSensitivePath, PrError, pushAndOpenPr } from "./pr.mts";
import { prNumberOf, pullState } from "./server/review.mts";
import { CHECK_HELD_MESSAGE, holdReason, standingHold } from "./checker/hold.mts";
import { readChanges } from "./checker/input.mts";
import { CheckerKeys, KEYS_FILE } from "./checker/keys.mts";
import { runCheck } from "./checker/run.mts";
import { readSettings } from "./settings.mts";
import { EventLog, Notes, notesBlock } from "./lib/events.mts";
import { serviceNames, startServices, stopServicesSync, type RunServices } from "./lib/services.mts";
import { startDeviceBridge, type DeviceBridge } from "./lib/device-bridge.mts";
import { makeWalkthroughVideo } from "./lib/voiceover.mts";
import { CloneError, createBranchDoor, createRunClone, dropLinkedPaths, fetchAgentBranch, fetchAgentBranchSync, removeRunClone, retireRunClone, sealRunClone } from "./lib/run-clone.mts";
import { safeGit } from "./lib/safe-git.mts";
import { parseRunRecord } from "./lib/guards.mts";
import { resolvePhoneSettings } from "./lib/phone.mts";
import { HOLD_END_TEXT, holdEnd, holdSocket, removeHoldNote, writeHoldNote } from "./lib/phone-hold.mts";
import type { HoldEnd } from "./lib/phone-hold.mts";
import type { NamedStep } from "./types.mts";
import { readFromAgentDir } from "./lib/safe-write.mts";
import { buildEgressEnv, egressEnabled, startBuildEgress, startEgress, stopBuildEgressSync, stopEgressSync, withoutCredentials, type RunEgress } from "./lib/egress.mts";
import { sandboxFilters, sandboxHardening } from "./lib/hardening.mts";
import { createRunLimits, folderBytes, freeBytesAt, freeSpaceProblem, gigabytes, sandboxLayerBytes, startDiskWatch } from "./lib/limits.mts";
import { sweepLeftovers } from "./server/launcher.mts";

const exec = promisify(execFile);

const issueId = process.argv[2]?.toUpperCase();
const flag = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
if (!issueId || !issueIdRe.test(issueId)) {
  console.error(`Usage: npm run agent -- ${config.issuePrefix}-123`);
  process.exit(1);
}

const repoRoot = config.repo;
const issueFile = path.join(dataDir, "issues", `${issueId}.md`);
const issue = await readFile(issueFile, "utf8").catch(() => {
  console.error(`Missing ${issueFile}. Write the issue text there first.`);
  process.exit(1);
});

// With the gateway on, the real Claude credential stays in the gateway: no
// sandbox variable and no command line on this computer ever holds it.
const gated = egressEnabled();
const agentEnv: Record<string, string> = gated ? withoutCredentials(sandboxEnv()) : sandboxEnv();

// Sandcastle loads <its working folder>/.sandcastle/.env into every sandbox
// and fills empty values from this process, which holds the host's secrets.
// Its working folder is the run's clone, where this computer never writes
// such a file. So one that is there was planted, and the run stops.
async function refuseRepoEnv(cloneDir: string) {
  const file = path.join(cloneDir, ".sandcastle", ".env");
  if (await lstat(file).catch(() => null)) {
    throw new Error(`${file} exists, and it would put variables of this computer into the sandbox. Nothing on this computer writes that file, so the run was stopped. Variables for agents belong in sandbox.env.`);
  }
}

// Project text from the config folder, inlined into the prompts.
const standards = configText("standards.md") || "No extra standards. Follow the repo's own rules.";
const sandboxGuide = configText("sandbox.md") || "Find the test and build commands in the repo's own docs.";
const walkGuide = configText("walkthrough.md") || "Find in the repo's own docs how to start the app.";

// The agent gets the same rules a session on this PC gets, read only: the
// global CLAUDE.md, user and project skills, and the project memory. Never
// all of ~/.claude, which holds the login and chat history.
const home = homedir();

// "<folder>/latest/<rest>" means the newest version folder there, so a plugin
// update does not silently take its skills away.
async function newestVersion(entry: string) {
  const at = entry.indexOf("/latest/");
  if (at === -1) return entry;
  const root = entry.slice(0, at);
  const versions = (await readdir(root).catch(() => [] as string[])).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  return path.join(root, versions.at(-1) ?? "latest", entry.slice(at + "/latest/".length));
}

// Skills are copied into one folder per run: `sandbox.skills` may name several
// folders (your own, plus single skills out of a plugin).
async function stageUserSkills() {
  const target = path.join(dataDir, "cache", `skills-${issueId}`);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const listed: string[] = [];
  for (const entry of (config.sandbox.skills ?? []).map(hostPath)) listed.push(await newestVersion(entry));
  for (const from of [path.join(home, ".claude", "skills"), ...listed]) {
    if (!(await stat(from).catch(() => null))) {
      if (listed.includes(from)) console.warn(`Skill folder not found, agents run without it: ${from}`);
      continue;
    }
    // A folder with a SKILL.md is one skill; anything else holds many.
    const single = await stat(path.join(from, "SKILL.md")).catch(() => null);
    await cp(from, single ? path.join(target, path.basename(from)) : target, { recursive: true, dereference: true });
  }
  return target;
}

const harnessMounts = [
  [path.join(home, ".claude", "CLAUDE.md"), "/home/agent/.claude/CLAUDE.md"],
  [await stageUserSkills(), "/home/agent/.claude/skills"],
  ...config.sandbox.mounts.map((m: { host: string; sandbox: string }) => [hostPath(m.host), m.sandbox]),
];
const mounts = [];
for (const [hostPath, sandboxPath] of harnessMounts) {
  if (await stat(hostPath).catch(() => null)) mounts.push({ hostPath, sandboxPath, readonly: true });
}

const SKILLS_MOUNT_POINT =
  'if [ -L .claude ] || [ -L .claude/skills ]; then echo "The branch has .claude or .claude/skills as a symlink. The run was stopped: replace the link with a real folder." >&2; exit 1; fi; mkdir -p .claude/skills';

const REPORT_DIR = ".agent-report";
const REPORT_FILE = /^[\w.-]+\.(html|png|jpe?g|webp)$/i;
// Phone screenshots are full size PNGs, up to about 1.5 MB each.
const REPORT_MAX_BYTES = 40 * 1024 * 1024;

// Copies the report the agent wrote in its worktree to where the dashboard
// serves it. The sandbox is still up and can swap the folder or a file for a
// link at any moment, so the read goes through lib/safe-write.mts: a file of
// this computer (say a tracker key) must never end up served on the tailnet.
async function collectReport(worktreePath: string): Promise<boolean> {
  // index.html first, so the size cap can only ever drop images.
  const files = await readFromAgentDir(path.join(worktreePath, REPORT_DIR), { pattern: REPORT_FILE, maxBytes: REPORT_MAX_BYTES, first: "index.html" });
  if (files?.[0]?.name !== "index.html") return false;

  const dest = path.join(dataDir, "reports", issueId!);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  for (const file of files) await writeFile(path.join(dest, file.name), file.data);
  return true;
}

const branch = branchFor(issueId);
const baseBranch = baseRef;
const prompt = (name: string) => path.join(toolDir, "prompts", `${name}-prompt.md`);

const title =
  issue.match(/^#\s+(.+)$/m)?.[1]?.replace(/^[A-Z][A-Z0-9]*-\d+\s*/, "").trim() ?? issueId;
const scope = scopeOf(title);

// --continue: the owner asked for changes after reading the report. The
// dashboard already wrote the queued run with the request; this attempt builds
// on the branch and commits of the earlier ones.
const continuing = process.argv.includes("--continue");
const queuedText = continuing || process.argv.includes("--from-run") ? await readFile(path.join(dataDir, "runs", `${issueId}.json`), "utf8").catch(() => null) : null;
const queued = queuedText === null ? null : parseRunRecord(queuedText);
// Going on with the default workflow would be a different run than the one that was asked for.
if (queuedText !== null && !queued) {
  console.error(`runs/${issueId}.json is not a readable run file.`);
  process.exit(1);
}
const workflow: Workflow = queued?.workflow ?? (await new WorkflowStore(dataDir).find(flag("workflow")));
type Step = NamedStep;
const steps = namedSteps(workflow.steps);
const stepOf = (kind: string) => steps.find((s) => s.kind === kind);
let carry: ConstructorParameters<typeof RunState>[1]["carry"];
if (continuing) {
  if (!queued?.feedback?.length) {
    console.error(`--continue needs a change request in runs/${issueId}.json`);
    process.exit(1);
  }
  carry = {
    iteration: queued.iteration ?? 2,
    feedback: queued.feedback,
    history: queued.history ?? [],
    commits: queued.commits ?? [],
    rounds: queued.rounds ?? [],
    files: queued.files ?? [],
    ship: queued.ship ?? null,
    plan: queued.plan ?? null,
    skip: queued.skip ?? [],
    open: queued.open,
    artifactUrl: queued.artifactUrl ?? null,
    heldCheck: queued.heldCheck ?? null,
  };
}
const builtBefore = !!carry && wasBuilt(carry);
const skip = carry?.skip ?? [];
const walks = Boolean(stepOf("walkthrough")) && !skip.includes("walkthrough");
const feedbackBlock = carry
  ? carry.feedback
      .map((f, i) => {
        if (i === carry!.feedback.length - 1) return `NEW, the reason for this attempt (${f.at}):\n${f.text}`;
        // Only an attempt that finished handled its request; one that failed
        // or was stopped left it open.
        const handled = carry!.history.find((h) => h.iteration === f.iteration)?.status === "done";
        return `${handled ? "Earlier, already handled" : "Earlier, NOT finished: still to do"} (${f.at}):\n${f.text}`;
      })
      .join("\n\n")
  : "None: this is the first attempt.";

const state = new RunState(repoRoot, {
  id: issueId,
  title,
  scope,
  branch,
  base: baseBranch,
  workflow,
  carry,
});
const events = new EventLog(dataDir, issueId);
const notes = new Notes(dataDir, issueId);
// The activity of earlier attempts stays; the dashboard groups it by attempt.
if (!continuing) await events.reset();
await notes.reset();
if (carry) {
  const latest = carry.feedback[carry.feedback.length - 1];
  void events.add({ type: "feedback", text: latest.text, iteration: carry.iteration });
}
await state.start("setup");
void events.add({ type: "phase", phase: "setup", round: 1, status: "running" });

let sandbox: Awaited<ReturnType<typeof sandcastle.createSandbox>> | undefined;
// Set once the run's clone exists; from then on its branch can be fetched out.
let clone: Awaited<ReturnType<typeof createRunClone>> | undefined;
const linkedPaths: string[] = config.sandbox.linkedPaths ?? [];
// Only the attempt that creates the branch may replace it. A later attempt
// must add to the commits the owner has already seen, maybe in an open PR.
const door = createBranchDoor(
  () => fetchAgentBranch({ repoRoot, dataDir, issueId: issueId!, branch, force: !continuing }),
  // On disk, so a cleanup after a kill or a reboot does not fetch either.
  () => sealRunClone({ dataDir, issueId: issueId! }),
);
const bringOut = door.bringOut;
let services: RunServices | undefined;
let egress: RunEgress | undefined;
let buildEgress: RunEgress | undefined;
let bridge: DeviceBridge | undefined;
let diskWatch: { stop: () => void } | undefined;
// What the sandbox container itself holds; a step must not repeat a name.
let boxEnv: Record<string, string> = {};
let videoFile: string | null = null;
let webVideoFile: string | null = null;
const deviceGuide = await readFile(path.join(toolDir, "guides", "phone.md"), "utf8");
// App walkthroughs drive the agent phone through the device bridge.
const usesPhone = Boolean(config.phone) && walks && (scope === "app" || scope === "full stack");
// Web walkthroughs drive a real Chrome on this PC through the same bridge.
const usesWeb = Boolean(config.web) && walks && (scope === "web" || scope === "full stack");
const webGuide = await readFile(path.join(toolDir, "guides", "web.md"), "utf8");

// Time and disk limits (see lib/limits.mts). Passing one fails the run with
// that reason through the normal path below. A run that is still here five
// minutes later is ended like a stop from the dashboard.
const limits = createRunLimits({
  runMs: config.sandbox.runMinutes * 60_000,
  stepMs: config.sandbox.stepMinutes * 60_000,
  onHardStop: () => process.kill(process.pid, "SIGTERM"),
});

// Stop from the dashboard is a SIGTERM; Ctrl+C, a closed terminal or a reboot
// skip finally blocks. Without this a dead run would show as running forever.
// Everything here is synchronous: once a sandbox exists, Sandcastle's own
// handler runs right after this one, tears the container down and exits.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    stopping = true;
    const stopped = signal === "SIGTERM";
    // Each step alone: one that fails must not keep the others from running.
    const step = (what: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        console.error(`${what} failed while stopping: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      }
    };
    const over = limits.tripped();
    // A run that only keeps its phone on is finished: its status stays.
    if (holding) removeHoldNote(dataDir, issueId!);
    else step("Writing the run's status", () =>
      state.endSync(over || !stopped ? "failed" : "stopped", over?.message ?? (stopped ? "Stopped from the dashboard" : `Interrupted (${signal})`)),
    );
    // The commits so far exist only in the clone. It stays on disk either
    // way, and the next attempt or the cleanup sweep fetches again. Not after
    // the last fetch: the branch then stays what the run checked.
    if (clone && sandbox && !door.closed) {
      try {
        fetchAgentBranchSync({ repoRoot, dataDir, issueId: issueId!, branch, force: !continuing });
      } catch (err) {
        console.error(`Commits not fetched out of ${clone.dir} yet: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The phone, its port forward and a running build belong to this run only.
    if (bridge) step("Closing the device bridge", () => bridge!.closeSync());
    step("Removing the run's services", () => stopServicesSync(issueId!, gated));
    if (gated) {
      // Both work by name, so they also catch a gateway whose start was interrupted half way.
      if (usesPhone) step("Removing the build's gateway", () => stopBuildEgressSync(issueId!));
      step("Removing the run's gateway", () => stopEgressSync(issueId!));
    }
    // process.once already removed this listener. If Sandcastle registered
    // its own (it does once a container exists, even mid setup), it tears the
    // container and worktree down and exits; otherwise exit here.
    if (process.listenerCount(signal) === 0) process.exit(130);
    setTimeout(() => process.exit(130), 15_000);
  });
}

// Every note the owner sent so far; each phase sees all of them.
const allNotes: string[] = [];

// What the owner's own steps found, for the steps after them.
const findings = new Map<string, { label: string; text: string }>();
const planText = () =>
  [
    state.run.plan ?? (stepOf("plan") ? "No plan was made." : "This workflow has no plan step. Work from the issue, and take the acceptance checks from it."),
    ...[...findings.values()].map(({ label, text }) => `## From the step "${label}"\n${text}`),
  ].join("\n\n");

async function agentRun(step: Step, args: Record<string, string>) {
  const phase = step.key;
  const round = state.run.round;
  await state.start(phase);
  void events.add({ type: "phase", phase, round, status: "running" });
  const fresh = await notes.takeNew();
  allNotes.push(...fresh);
  for (const text of fresh) void events.add({ type: "note", text, delivered: true });
  limits.check();
  await refuseRepoEnv(clone!.dir);
  // Sandcastle refuses a name that is in both. The container's own value
  // wins: with the gateway on, that is where the Claude variables live.
  const stepEnv = Object.fromEntries(Object.entries(agentEnv).filter(([key]) => !(key in boxEnv)));
  const clock = limits.step(step.label);
  const result = await sandbox!.run({
    name: step.agent,
    maxIterations: 1,
    signal: clock.signal,
    agent: sandcastle.claudeCode(step.model, { env: stepEnv }),
    promptFile: prompt(step.kind),
    promptArgs: {
      ISSUE_ID: issueId!,
      ISSUE: issue!,
      BASE: baseBranch,
      BRANCH: branch,
      PROJECT: config.name,
      BRANCH_BASE: config.baseBranch,
      STANDARDS: standards,
      SANDBOX: sandboxGuide,
      START: walkGuide,
      NOTES: notesBlock(allNotes),
      ROUND: String(round),
      MAX_ROUNDS: String(state.run.maxRounds),
      SCOPE: scope,
      PLAN: planText(),
      STEP: step.label,
      INSTRUCTIONS: step.instructions || "None.",
      FEEDBACK: feedbackBlock,
      DEVICE: [
        usesPhone
          ? "An Android agent phone with this branch's app, driven through the device bridge (see \"The agent phone\")."
          : "No phone for this run.",
        usesWeb
          ? "A Chrome browser on the host for the web portal and site, driven through the same bridge (see \"The browser\")."
          : "No browser for this run.",
      ].join(" "),
      DEVICE_GUIDE: [usesPhone ? deviceGuide : "", usesWeb ? webGuide : ""].filter(Boolean).join("\n\n"),
      MEDIA: [
        videoFile ? "an app walkthrough video `walkthrough.mp4`" : null,
        webVideoFile ? "a web walkthrough video `walkthrough-web.mp4`" : null,
      ].filter(Boolean).join(" and ") || "no walkthrough video for this run",
      ...args,
    },
    logging: {
      type: "file",
      path: path.join(dataDir, "logs", `agent-${issueId!.toLowerCase()}-${step.agent}.log`),
      onAgentStreamEvent: events.streamHandler(phase, round),
    },
  }).catch((err: unknown) => {
    // An aborted step fails with whatever Sandcastle makes of it. The limit
    // that aborted it is the reason the owner needs.
    throw limits.tripped() ?? err;
  }).finally(clock.end);
  await state.addTokens(phase, await events.usage(phase, round, result.iterations));
  return result;
}

async function finishPhase(phase: PhaseKey, status: "done" | "failed" | "skipped", summary: string | null = null) {
  await state.finish(phase, status, summary);
  void events.add({ type: "phase", phase, round: state.run.round, status, note: summary ?? undefined });
}

async function removeStaleWorktree(b: string) {
  const run = (args: string[]) => safeGit(repoRoot, args).catch(() => "");
  let current: string | null = null;
  for (const line of (await run(["worktree", "list", "--porcelain"])).split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice(9);
    // Only Sandcastle's own worktrees: a checkout a person made stays.
    if (line === `branch refs/heads/${b}` && current?.startsWith(path.join(repoRoot, ".sandcastle", "worktrees") + path.sep)) {
      // Linked folders point into the main checkout; drop the links first so
      // removing the worktree can never reach through them.
      await dropLinkedPaths(current, linkedPaths);
      await run(["worktree", "remove", "--force", current]);
    }
  }
  await run(["worktree", "prune"]);
}

async function film() {
  if (!bridge) return;
  await bridge.stopRecording().catch(() => {});
  // A video problem must not fail a walkthrough that already ran.
  const make = (segments: string[], narration: { at: number; text: string }[], name: string) =>
    makeWalkthroughVideo({
      segments,
      narration,
      outFile: path.join(dataDir, "video", issueId!, `${name}.mp4`),
      workDir: path.join(dataDir, "video", issueId!, `work-${name}`),
      log: (line) => console.log(line),
    }).catch((err) => {
      console.log(`voiceover failed (${name}): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
  videoFile = await make([...bridge.recordings], [...bridge.narration], "walkthrough");
  webVideoFile = bridge.web ? await make([...bridge.web.recordings], [...bridge.web.narration], "walkthrough-web") : null;
}

// Served next to the report. Called after it, because it empties the folder.
async function publishVideos() {
  const dir = path.join(dataDir, "reports", issueId!);
  if (videoFile || webVideoFile) await mkdir(dir, { recursive: true });
  if (videoFile) {
    await cp(videoFile, path.join(dir, "walkthrough.mp4"));
    await state.set("videoUrl", `/reports/${issueId}/walkthrough.mp4`);
  }
  if (webVideoFile) {
    await cp(webVideoFile, path.join(dir, "walkthrough-web.mp4"));
    await state.set("webVideoUrl", `/reports/${issueId}/walkthrough-web.mp4`);
  }
}

// The independent check: another provider's model reads the commit the run
// ended on. It runs here, on this computer, as plain requests. Nothing of what
// it says is passed to an agent: not into a prompt, not into the sandbox. The
// result goes to the run file, which only the dashboard reads. Returns why the
// push is held, or null.
async function independentCheck(step: Step, headSha: string | null): Promise<string | null> {
  await state.start(step.key);
  void events.add({ type: "phase", phase: step.key, round: state.run.round, status: "running" });
  if (!state.run.commits.length || !headSha) {
    await finishPhase(step.key, "skipped", "No commits to check");
    return null;
  }
  const before = standingHold(state.run, headSha);
  if (before) {
    await state.set("check", before);
    await finishPhase(step.key, "failed");
    console.log("Independent check: this commit was already checked and held. The result stands.");
    return holdReason(before);
  }
  const clock = limits.step(step.label);
  const result = await runCheck({
    step,
    system: await readFile(prompt("check"), "utf8"),
    issueId: issueId!,
    title,
    issue: issue!,
    plan: state.run.plan,
    summaries: state.run.phases.filter((p) => p.agent && p.summary).map((p) => ({ step: p.label, text: p.summary ?? "" })),
    baseSha: state.run.baseSha,
    headSha,
    maxDiffBytes: config.checker.maxDiffKb * 1000,
    totalMs: config.checker.timeoutSeconds * 1000,
    signal: clock.signal,
    isSensitive: isSensitivePath,
    resolve: (id) => new CheckerKeys(path.join(configDir, KEYS_FILE)).resolve(id),
    readChanges: (base, tip) => readChanges(repoRoot, base, tip),
  }).finally(clock.end);
  // A passed limit ends the run; what the check said then no longer matters.
  limits.check();
  await state.set("check", result);
  const held = holdReason(result);
  // No summary on the step itself: a lead can read step summaries, and from
  // there they could reach an agent. The dashboard shows the result from `check`.
  await finishPhase(step.key, held ? "failed" : "done");
  console.log(`Independent check by ${result.providerName} ${result.model}: finished in ${Math.round(result.ms / 1000)} s. The result is on the dashboard.`);
  return held;
}

// After the run: the phone, the sandbox and the backend in it stay on, and
// the owner uses the app from the dashboard. The run is finished by then and
// its file is no longer written here: the dashboard owns it from now on.
let holding = false;
// Set once the run wrote "done".
let finished = false;
async function holdPhoneForOwner() {
  const settings = config.phone ? resolvePhoneSettings(config.phone, hostPath) : null;
  if (!bridge || !settings || !settings.holdMs || !bridge.phoneRunning() || stopping) return;
  // The run's clocks are for agents. The hold has its own.
  limits.finish();
  holding = true;
  const since = Date.now();
  const startedAt = state.run.startedAt;
  writeHoldNote(dataDir, {
    issueId: issueId!,
    token: await bridge.handToOwner(holdSocket(dataDir, issueId!)),
    since: new Date(since).toISOString(),
    until: new Date(since + settings.holdMs).toISOString(),
  });
  console.log(`The phone stays on for the owner, for up to ${Math.round(settings.holdMs / 3_600_000)} hours.`);
  let why: HoldEnd | null = null;
  let pr = "OPEN";
  let asked = 0;
  try {
    while (!why) {
      await new Promise((r) => setTimeout(r, 5_000));
      // Read only: another attempt has a new start time, the PR is opened by the dashboard.
      const now = parseRunRecord(await readFile(path.join(dataDir, "runs", `${issueId}.json`), "utf8").catch(() => ""));
      // GitHub knows a merge by hand too. Asked once a minute; no answer changes nothing.
      // An attempt that pushed nothing has no PR of its own: the branch's last one counts.
      const n = prNumberOf(now?.prUrl ?? [...(now?.history ?? [])].reverse().find((h) => h.prUrl)?.prUrl);
      if (n && Date.now() - asked >= 60_000) {
        asked = Date.now();
        pr = await pullState(n, repoRoot).then((p) => p.state, () => pr);
      }
      why = holdEnd({
        now: Date.now(),
        since,
        lastUse: bridge.lastUse(),
        waiting: bridge.waiting(),
        idleMs: settings.idleMs,
        maxMs: settings.holdMs,
        stopping,
        merged: pr === "MERGED" || now?.merge?.status === "merged",
        closed: pr === "CLOSED",
        continued: !now || now.startedAt !== startedAt,
        phoneRunning: bridge.phoneRunning(),
      });
    }
  } finally {
    removeHoldNote(dataDir, issueId!);
    console.log(`The phone goes off: ${why ? HOLD_END_TEXT[why] : "the run ended"}.`);
  }
}

const givePhoneBack = async () => {
  if (!bridge?.phoneRunning()) return;
  await bridge.givePhone().catch((err) => console.error(`Giving the phone back failed: ${err instanceof Error ? err.message : String(err)}`));
};

// One phone for every run. This run waits in line here, before the step's own
// clock starts: time spent waiting counts against the run's limit only, never
// against the step's. A walk without the phone still runs, and its app checks
// go to a human.
async function waitForPhone(step: Step) {
  if (!bridge) return;
  await state.start(step.key);
  const round = state.run.round;
  const since = new Date().toISOString();
  const turn = await bridge.takePhone({
    shouldStop: () => stopping || Boolean(limits.tripped()),
    onWait: (holder, ahead) => {
      void state.set("phoneWait", { holder, ahead, since });
      void events.add({ type: "phone", phase: step.key, round, status: "waiting", holder, text: `Waiting for the phone (in use by ${holder})` });
      console.log(`Waiting for the phone (in use by ${holder}, ${ahead} ahead in line)`);
    },
  });
  if (state.run.phoneWait) await state.set("phoneWait", null);
  limits.check();
  const waited = Math.round(turn.waitedMs / 1000);
  if (turn.ok) {
    void events.add({ type: "phone", phase: step.key, round, status: "ready", text: waited >= 5 ? `Got the phone after ${waited} s in line` : "Got the phone" });
  } else {
    void events.add({ type: "phone", phase: step.key, round, status: "none", text: `Walking without the phone: ${turn.message}` });
    console.log(`No phone for this walk: ${turn.message}`);
  }
}

const allShas: string[] = (carry?.commits ?? []).map((c) => c.sha);
const addCommits = async (r: { commits: { sha: string }[] }) => {
  // The run record reads commits from the owner's repo, so they go there first.
  await bringOut();
  allShas.push(...r.commits.map((c) => c.sha));
  await state.refreshGit(allShas);
};

try {
  // What dead runs left behind goes first: their clones, containers, networks
  // and volumes. This run is alive, so nothing of its own is touched.
  for (const line of await sweepLeftovers({ repoRoot, runsDir: path.join(dataDir, "runs") })) console.log(`cleanup: ${line}`);
  // A run that fills the disk takes the desktop and every other run with it.
  const floorBytes = gigabytes(config.sandbox.minFreeGb);
  const dockerRoot = await exec("docker", ["info", "--format", "{{.DockerRootDir}}"], { timeout: 30_000 }).then((r) => r.stdout.trim(), () => "");
  for (const [dir, where] of [[dataDir, "the data folder"], [dockerRoot, "Docker's data"]] as const) {
    const short = dir ? freeSpaceProblem({ freeBytes: await freeBytesAt(dir), floorBytes, where }) : null;
    if (short) throw new Error(short);
  }
  // Worktrees from before runs had clones sit in the owner's repo and would
  // block fetching into the branch.
  if (continuing) await removeStaleWorktree(branch);
  // A stopped attempt keeps its clone. Its commits are saved; its uncommitted
  // leftovers are not worth keeping.
  const left = await retireRunClone({ repoRoot, dataDir, issueId, branch, linkedPaths });
  if (left.action === "kept") {
    throw new Error(`The working copy of the last attempt could not be cleared: ${left.reason} Fix that, or delete ${path.join(dataDir, "clones", issueId)} to drop its unsaved commits.`);
  }
  clone = await createRunClone({
    repoRoot,
    dataDir,
    issueId,
    branch,
    baseBranch: config.baseBranch,
    depth: config.sandbox.cloneDepth,
    reuseBranch: continuing,
  });
  await state.set("baseSha", clone.baseSha);
  console.log(`Clone for this run: ${clone.dir} (base ${clone.baseSha.slice(0, 9)})`);
  await refuseRepoEnv(clone.dir);
  const watched = [clone.dir, path.join(dataDir, "build", issueId), path.join(dataDir, "video", issueId)];
  diskWatch = startDiskWatch({
    everyMs: config.sandbox.diskCheckSeconds * 1000,
    limitBytes: gigabytes(config.sandbox.diskGb),
    floorBytes,
    measure: async () => ({
      hostBytes: await folderBytes(watched),
      layerBytes: await sandboxLayerBytes(sandboxFilters(issueId!)),
      freeBytes: await freeBytesAt(dataDir),
    }),
    onOver: (err) => {
      console.error(err.message);
      limits.trip(err);
    },
    log: (line) => console.log(line),
  });

  const names = serviceNames(issueId);
  // The gateway comes first: the services and the sandbox join its network,
  // which has no other way out. Only a run with a phone or a browser keeps an
  // address of this computer on it, for the device bridge.
  egress = gated ? await startEgress(issueId, { noProxy: [names.mongo, names.redis], hostAccess: usesPhone || usesWeb }) : undefined;
  services = await startServices(issueId, egress?.network);
  const network = egress?.network ?? services.network;
  // The phone build fetches from hosts no agent shell should reach, so it
  // gets a gateway of its own. A network named in the config is the owner's
  // choice and is used as it is.
  const ownBuildNetwork = typeof config.phone?.buildNetwork === "string";
  if (gated && usesPhone && !ownBuildNetwork) {
    buildEgress = await startBuildEgress(issueId, config.phone?.buildAllow ?? BUILD_ALLOW_DEFAULT);
  }
  if (usesPhone || usesWeb) {
    bridge = await startDeviceBridge({
      phone: usesPhone,
      web: usesWeb,
      issueId,
      // The build reads commits from the owner's repo only. The host fetches
      // the agent branch into it first, which is the one checked door from a
      // clone, and the build then takes exactly that commit.
      repoRoot,
      branch,
      commitToBuild: async () => {
        try {
          return await door.bringOutForAgent();
        } catch (err) {
          // Only these are for the agent to read, and they name no host folder.
          if (err instanceof CloneError && (err.code === "non_fast_forward" || err.code === "door_closed")) throw err;
          console.error(`build: ${err instanceof Error ? err.message : String(err)}`);
          throw new Error("This PC could not take over the branch's commits, so nothing was built. The owner finds the reason in the run log.");
        }
      },
      network,
      buildNetwork: buildEgress?.network,
      buildEnv: buildEgress ? buildEgressEnv(buildEgress.proxy) : undefined,
      reportDir: () => (sandbox ? path.join(sandbox.worktreePath, REPORT_DIR) : null),
      liveFile: path.join(dataDir, "live", `${issueId}.png`),
      phoneDir: path.join(dataDir, "phone"),
      videoDir: path.join(dataDir, "video", issueId),
      log: (line) => console.log(line),
    });
  }
  boxEnv = {
    ...services.env,
    // After the services' own: nothing from the config may point the sandbox
    // at another proxy or another API address.
    ...egress?.env,
    AGENT_BRIDGE_URL: bridge?.url ?? "",
    AGENT_BRIDGE_TOKEN: bridge?.token ?? "",
  };
  const shadowed = Object.keys(agentEnv).filter((key) => key in boxEnv);
  if (shadowed.length) console.warn(`sandbox.env sets ${shadowed.join(", ")}, which this run sets itself. The run's own values are used.`);
  limits.check();
  sandbox = await sandcastle.createSandbox({
    // The only .git mounted into the sandbox is this clone's.
    cwd: clone.dir,
    branch,
    baseBranch,
    // Caps keep one runaway agent from starving the desktop. The run's own network holds its private services.
    sandbox: docker({
      imageName: config.sandbox.image,
      memory: config.sandbox.memory,
      cpus: config.sandbox.cpus,
      pidsLimit: 4096,
      mounts,
      network,
      env: boxEnv,
      ...sandboxHardening(issueId),
    }),
    hooks: {
      host: {
        // Docker would create this mount point as root inside the worktree,
        // and the worktree could then not be removed. A continued branch can
        // hold `.claude` as a committed link, and mkdir would follow it to
        // any folder of this computer: such a branch does not get a sandbox.
        onWorktreeReady: [{ command: SKILLS_MOUNT_POINT }],
      },
      sandbox: {
        // Fresh install in the container: the host's own dependency folders
        // are not mounted here.
        onSandboxReady: [
          ...[...config.sandbox.install, ...(usesWeb ? config.sandbox.webInstall : [])].map((command: string) => ({
            command,
            timeoutMs: 900_000,
          })),
        ],
      },
    },
  });
  // The branch exists in the owner's repo from the start, as later steps and
  // a continued attempt expect, even if no commit follows.
  await bringOut();
  await finishPhase("setup", "done");

  try {
    const { blocked, ready, shippable } = await runFlow({
      steps,
      fixRounds: workflow.fixRounds,
      continuing,
      builtBefore,
      skip,
      open: state.run.open,
      act: {
        setOpen: (open: { unreviewed: boolean; attention: string[] }) => state.set("open", open),
        setRound: (n: number) => state.set("round", n),
        setPlan: (text: string | null) => state.set("plan", text),
        addFinding: (step: Step, text: string) => void findings.set(step.key, { label: step.label, text }),
        finish: (step: Step, status: "done" | "failed" | "skipped", summary: string | null) => finishPhase(step.key, status, summary),
        addRound: async (result: Parameters<RunState["addRound"]>[0]) => {
          await state.addRound(result);
          for (const c of result.checks) {
            void events.add({ type: "check", phase: "walkthrough", round: result.round, step: c.step, result: c.result, evidence: c.evidence });
          }
        },
        run: async (step: Step, args: Record<string, string>) => {
          // Only the last walk is kept on video: it shows the version that ships.
          if (step.kind === "walkthrough") bridge?.resetRecording();
          const withPhone = step.kind === "walkthrough" && usesPhone;
          // The phone outlives its walk, so that the owner can use it after
          // the last one. It goes back as soon as a step follows that is not a
          // walk: other runs get it while this one fixes what the walk found.
          if (withPhone) await waitForPhone(step);
          else await givePhoneBack();
          let result: Awaited<ReturnType<typeof agentRun>>;
          try {
            result = await agentRun(step, args);
            if (step.kind === "walkthrough") await film();
          } catch (err) {
            await givePhoneBack();
            throw err;
          }
          // Also for steps that must not commit: whatever they did commit
          // counts, so the branch and the dashboard agree.
          const before = allShas.length;
          await addCommits(result);
          return { stdout: result.stdout, commits: allShas.length - before };
        },
      },
    });

    // A limit passed while this computer worked between steps (the video, the
    // fetch) aborted nothing, and must still end the run.
    limits.check();
    if (blocked) {
      for (const p of state.run.phases) if (p.status === "pending") await finishPhase(p.key, "skipped");
      await state.end("blocked", blocked);
      console.log(`\nBlocked: ${blocked}`);
    } else {
      await state.set("outcome", ready ? "ready" : "needs_human");

      // The steps that change code are over, so this is the last fetch. The
      // sandbox stays up for the report, but from here on the branch in the
      // owner's repo stays where it is: the report and the PR below are about
      // this commit, and whatever is committed in the sandbox later is not
      // taken over, by this run or by a cleanup.
      door.endAgentAccess();
      const tried = await door.last();
      await state.set("headSha", tried);
      // After the last fetch: the commit it reads is the one a push sends.
      const checkStep = stepOf("check");
      const held = checkStep ? await independentCheck(checkStep, tried) : null;
      if (held) await state.set("outcome", "needs_human");
      // A report problem must not fail a run whose code is already reviewed.
      const report = skip.includes("report") ? undefined : stepOf("report");
      if (!report) await publishVideos().catch((err) => console.log(`video not published: ${err}`));
      else try {
        // A step left out at first still runs when the walkthrough finds problems.
        // Only steps of agents: the reporter is told nothing about the independent check.
        const leftOut = state.run.phases.filter((p) => p.status === "skipped" && p.agent).map((p) => p.label);
        const written = await agentRun(report, {
          REPORT_DIR,
          IMPLEMENTER: findModel(stepOf("implement")?.model)?.label ?? "unknown",
          REVIEWER: findModel(stepOf("review")?.model)?.label ?? "nobody (this workflow has no review step)",
          SKIPPED: leftOut.length ? `This attempt did not run: ${leftOut.join(", ")}. Say so in the verdict. Results from earlier attempts are from before this one's changes.` : "This attempt ran every step.",
          WALKTHROUGH: stepOf("walkthrough") ? JSON.stringify(state.run.rounds, null, 2) : "This workflow has no walkthrough step: nothing was tried on the running app. Say so in the verdict.",
        });
        // The reporter must not commit, and a commit of its is not taken over.
        if (written.commits.length) console.log(`The report step made ${written.commits.length} commit(s). They stay in the sandbox and are not part of the branch.`);
        if (await collectReport(sandbox.worktreePath)) {
          await publishVideos();
          await state.set("artifactUrl", `/reports/${issueId}/`);
          await finishPhase("report", "done");
        } else {
          await finishPhase("report", "failed", "The reporter wrote no index.html");
        }
      } catch (err) {
        await finishPhase("report", "failed", err instanceof Error ? err.message : String(err));
        // A passed limit ends the run. Any other report problem does not.
        limits.check();
      }


      limits.check();
      await state.end("done");
      finished = true;
      // Auto PR is read at the end, so flipping it mid run still counts. A run
      // that still needs a human never opens its PR by itself.
      // "Fix review comments" pushes on its own: the owner asked for push and
      // merge when they sent it. The merge itself waits on the review bot and CI.
      const ship = Boolean(state.run.ship);
      const auto = ship || (await readSettings(dataDir)).autoPr;
      // The PR is already open and seen by the owner; review fixes ship when
      // nothing failed, even with steps left for a human (no web walk yet).
      const goAhead = ship ? shippable : state.run.outcome === "ready";
      if (held) {
        // Held like a change to CI files: no push by itself, with or without
        // Auto PR, and the Pull request step shows why with "Push anyway".
        // Asked the same way a push would, so files held back show next to it.
        const problem = await heldBack({ repoRoot, run: state.run }).catch(() => null);
        await state.set("prError", { ...(problem ?? { code: "check_held", message: CHECK_HELD_MESSAGE }), check: problem?.check ?? held });
        await finishPhase("pr", "failed", CHECK_HELD_MESSAGE);
      } else if (auto && goAhead) {
        await state.start("pr");
        try {
          // Nothing is waved through here: a held push waits for the owner.
          const { url: prUrl, sha } = await pushAndOpenPr({ repoRoot, run: state.run });
          await state.set("prUrl", prUrl);
          await finishPhase("pr", "done", ship ? "Fixes pushed, merge waits on the review bot and CI" : "Opened automatically");
          if (ship) {
            const at = new Date().toISOString();
            // The old PR was merged or closed meanwhile: the fixes went to a
            // new one, which the owner has not seen. That one waits for them.
            if (prUrl !== state.run.ship!.prUrl) {
              await state.set("merge", { status: "stopped", reason: `Fixes went to a new PR: ${prUrl}`, at });
            } else {
              // The commit that was checked and pushed, not whatever the branch names now.
              await state.set("merge", { status: "waiting", reason: null, at, sha });
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // A held back push keeps its file list, so the dashboard can show each diff.
          await state.set("prError", err instanceof PrError ? err.problem() : { code: "pr_failed", message });
          await finishPhase("pr", "failed", message);
        }
      } else {
        await state.finish(
          "pr",
          "pending",
          auto ? (walks ? "Not opened automatically: it needs your look first" : "Not opened automatically: there was no walkthrough, so it needs your look") : "Waiting for you to push and open the PR",
        );
      }
      console.log(`\nDone (${state.run.outcome}). Inspect with: git log --oneline ${baseBranch}..${branch}`);
      // The run is finished and its file belongs to the dashboard now: no
      // problem with the phone may change how the run ended.
      await holdPhoneForOwner().catch((err) => console.error(`Keeping the phone on failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  } finally {
    await sandbox.close();
  }
} catch (err) {
  // A stop already wrote the final status; the error is the torn down sandbox.
  if (stopping) process.exit(130);
  // After "done" the run file is the dashboard's: a late problem (the
  // sandbox would not close) is logged and changes nothing in it.
  if (finished) throw err;
  // The original error matters more than a failed status write.
  await state.end("failed", err instanceof Error ? err.message : String(err)).catch(() => {});
  throw err;
} finally {
  diskWatch?.stop();
  const tidy = (what: string) => (err: unknown) => console.error(`${what} failed, the next cleanup removes what is left: ${err instanceof Error ? err.message : String(err)}`);
  await bridge?.close().catch(tidy("Closing the device bridge"));
  await services?.stop().catch(tidy("Removing the run's services"));
  // Last: the sandbox and the services sat on the gateway's network.
  await buildEgress?.cleanup().catch(tidy("Removing the build's gateway"));
  await egress?.cleanup().catch(tidy("Removing the run's gateway"));
  // Last look into the clone, then it goes. If its commits cannot be saved it
  // stays for the next attempt or the cleanup sweep, and the owner is told.
  // After the run's last fetch there is no other look: what the clone got
  // since then was never checked by any step.
  if (clone) {
    try {
      if (!door.closed) await bringOut();
      await removeRunClone({ dataDir, issueId, linkedPaths });
    } catch (err) {
      console.error(`The run's clone was kept at ${clone.dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // The skills staged for this run are copies; the next run stages its own.
  await rm(path.join(dataDir, "cache", `skills-${issueId}`), { recursive: true, force: true }).catch(tidy("Removing the staged skills"));
  limits.finish();
}
