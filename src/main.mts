// One issue per run, in one Docker sandbox on branch agent/<issue-id> from the
// base branch, through the steps of its workflow (see flow.mjs), then the PR.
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
import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { namedSteps } from "../public/workflow-rules.js";
import { RunState, type PhaseKey, type Workflow } from "./run-state.mts";
import { baseRef, branchFor, extraSandboxKeys, config, configText, dataDir, hostPath, issueIdRe, sandboxEnv, toolDir } from "./config.mjs";
import { runFlow } from "./flow.mjs";
import { findModel } from "./models.mjs";
import { scopeOf } from "./pipeline.mjs";
import { WorkflowStore } from "./workflows.mjs";
import { pushAndOpenPr } from "./pr.mjs";
import { readSettings } from "./settings.mjs";
import { EventLog, Notes, notesBlock } from "./lib/events.mts";
import { startServices, stopServicesSync, type RunServices } from "./lib/services.mts";
import { startDeviceBridge, type DeviceBridge } from "./lib/device-bridge.mts";
import { makeWalkthroughVideo } from "./lib/voiceover.mts";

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

const leaked = extraSandboxKeys(
  await readFile(path.join(repoRoot, ".sandcastle", ".env"), "utf8").catch(() => ""),
  sandboxEnv(),
);
if (leaked.length) {
  console.error(`${repoRoot}/.sandcastle/.env would put these into the sandbox: ${leaked.join(", ")}. Move them to sandbox.env if the agents may see them, or remove them.`);
  process.exit(1);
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

const REPORT_DIR = ".agent-report";
const REPORT_FILE = /^[\w.-]+\.(html|png|jpe?g|webp)$/i;
// Phone screenshots are full size PNGs, up to about 1.5 MB each.
const REPORT_MAX_BYTES = 40 * 1024 * 1024;

// Copies the report the agent wrote in its worktree to where the dashboard
// serves it. The folder is agent controlled, so only regular files are taken,
// opened with O_NOFOLLOW: a symlink to a host file (say the Linear key) must
// never end up served on the tailnet.
async function collectReport(worktreePath: string): Promise<boolean> {
  const src = path.join(worktreePath, REPORT_DIR);
  const dir = await lstat(src).catch(() => null);
  if (!dir?.isDirectory()) return false;
  const files = (await readdir(src, { withFileTypes: true }))
    .filter((e) => e.isFile() && REPORT_FILE.test(e.name))
    .map((e) => e.name)
    // index.html first, so the size cap can only ever drop images.
    .sort((a, b) => Number(b === "index.html") - Number(a === "index.html"));
  if (files[0] !== "index.html") return false;

  const dest = path.join(dataDir, "reports", issueId!);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  let total = 0;
  for (const name of files) {
    let handle;
    try {
      handle = await open(path.join(src, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      continue;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || total + info.size > REPORT_MAX_BYTES) continue;
      total += info.size;
      await writeFile(path.join(dest, name), await handle.readFile());
    } finally {
      await handle.close();
    }
  }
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
const queued =
  continuing || process.argv.includes("--from-run")
    ? JSON.parse(await readFile(path.join(dataDir, "runs", `${issueId}.json`), "utf8").catch(() => "{}"))
    : null;
const workflow: Workflow = queued?.workflow ?? (await new WorkflowStore(dataDir).find(flag("workflow")));
type Step = Workflow["steps"][number] & { key: string; agent: string; label: string };
const steps = namedSteps(workflow.steps) as Step[];
const stepOf = (kind: string) => steps.find((s) => s.kind === kind);
let carry: ConstructorParameters<typeof RunState>[1]["carry"];
if (continuing) {
  if (!Array.isArray(queued.feedback) || !queued.feedback.length) {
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
  };
}
// The earlier attempts left working code only if one of them finished with
// commits; a blocked or stopped first attempt built nothing to change.
const builtBefore = !!carry && carry.commits.length > 0 && carry.history.some((h) => h.status === "done");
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
let services: RunServices | undefined;
let bridge: DeviceBridge | undefined;
let videoFile: string | null = null;
let webVideoFile: string | null = null;
const deviceGuide = await readFile(path.join(toolDir, "guides", "phone.md"), "utf8");
// App walkthroughs drive the agent phone through the device bridge.
const usesPhone = Boolean(config.phone) && Boolean(stepOf("walkthrough")) && (scope === "app" || scope === "full stack");
// Web walkthroughs drive a real Chrome on this PC through the same bridge.
const usesWeb = Boolean(config.web) && Boolean(stepOf("walkthrough")) && (scope === "web" || scope === "full stack");
const webGuide = await readFile(path.join(toolDir, "guides", "web.md"), "utf8");

// Stop from the dashboard is a SIGTERM; Ctrl+C, a closed terminal or a reboot
// skip finally blocks. Without this a dead run would show as running forever.
// Everything here is synchronous: once a sandbox exists, Sandcastle's own
// handler runs right after this one, tears the container down and exits.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    stopping = true;
    const stopped = signal === "SIGTERM";
    try {
      state.endSync(stopped ? "stopped" : "failed", stopped ? "Stopped from the dashboard" : `Interrupted (${signal})`);
    } catch {
      // The status write must not block the cleanup below.
    }
    stopServicesSync(issueId!);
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
  const result = await sandbox!.run({
    name: step.agent,
    maxIterations: 1,
    agent: sandcastle.claudeCode(step.model, { env: sandboxEnv() }),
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
  });
  await state.addTokens(phase, await events.usage(phase, round, result.iterations));
  return result;
}

async function finishPhase(phase: PhaseKey, status: "done" | "failed" | "skipped", summary: string | null = null) {
  await state.finish(phase, status, summary);
  void events.add({ type: "phase", phase, round: state.run.round, status, note: summary ?? undefined });
}

async function removeStaleWorktree(b: string) {
  const { execFile } = await import("node:child_process");
  const run = (args: string[]) =>
    new Promise<string>((resolve) =>
      execFile("git", ["-C", repoRoot, ...args], (err, stdout) => resolve(err ? "" : stdout)),
    );
  let current: string | null = null;
  for (const line of (await run(["worktree", "list", "--porcelain"])).split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice(9);
    // Only Sandcastle's own worktrees: a checkout a person made stays.
    if (line === `branch refs/heads/${b}` && current?.startsWith(path.join(repoRoot, ".sandcastle", "worktrees") + path.sep)) {
      // Linked folders point into the main checkout; drop the links first so
      // removing the worktree can never reach through them.
      for (const link of config.sandbox.linkedPaths ?? []) {
        const at = path.join(current, link);
        if ((await lstat(at).catch(() => null))?.isSymbolicLink()) await rm(at);
      }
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

const allShas: string[] = (carry?.commits ?? []).map((c) => c.sha);
const addCommits = async (r: { commits: { sha: string }[] }) => {
  allShas.push(...r.commits.map((c) => c.sha));
  await state.refreshGit(allShas);
};

try {
  // A stopped attempt keeps its worktree, and git refuses a second checkout
  // of the same branch. Its uncommitted leftovers are not worth keeping.
  if (continuing) await removeStaleWorktree(branch);
  services = await startServices(issueId);
  if (usesPhone || usesWeb) {
    bridge = await startDeviceBridge({
      phone: usesPhone,
      web: usesWeb,
      issueId,
      repoRoot,
      branch,
      network: services.network,
      reportDir: () => (sandbox ? path.join(sandbox.worktreePath, REPORT_DIR) : null),
      liveFile: path.join(dataDir, "live", `${issueId}.png`),
      videoDir: path.join(dataDir, "video", issueId),
      log: (line) => console.log(line),
    });
  }
  sandbox = await sandcastle.createSandbox({
    cwd: repoRoot,
    branch,
    baseBranch,
    // Caps keep one runaway agent from starving the desktop. The run's own network holds its private services.
    sandbox: docker({
      imageName: config.sandbox.image,
      memory: config.sandbox.memory,
      cpus: config.sandbox.cpus,
      pidsLimit: 4096,
      mounts,
      network: services.network,
      env: {
        ...services.env,
        AGENT_BRIDGE_URL: bridge?.url ?? "",
        AGENT_BRIDGE_TOKEN: bridge?.token ?? "",
      },
    }),
    hooks: {
      host: {
        // Docker would create this mount point as root inside the worktree,
        // and the worktree could then not be removed.
        onWorktreeReady: [{ command: "mkdir -p .claude/skills" }],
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
  await finishPhase("setup", "done");

  try {
    const { blocked, ready, shippable } = await runFlow({
      steps,
      fixRounds: workflow.fixRounds,
      continuing,
      builtBefore,
      act: {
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
          const result = await agentRun(step, args);
          if (step.kind === "walkthrough") await film();
          // Also for steps that must not commit: whatever they did commit
          // counts, so the branch and the dashboard agree.
          const before = allShas.length;
          await addCommits(result);
          return { stdout: result.stdout, commits: allShas.length - before };
        },
      },
    });

    if (blocked) {
      for (const p of state.run.phases) if (p.status === "pending") await finishPhase(p.key, "skipped");
      await state.end("blocked", blocked);
      console.log(`\nBlocked: ${blocked}`);
    } else {
      await state.set("outcome", ready ? "ready" : "needs_human");

      // A report problem must not fail a run whose code is already reviewed.
      const report = stepOf("report");
      const head = async () => (await exec("git", ["-C", repoRoot, "rev-parse", `refs/heads/${branch}`])).stdout.trim();
      const tried = await head();
      if (!report) await publishVideos().catch((err) => console.log(`video not published: ${err}`));
      else try {
        const written = await agentRun(report, {
          REPORT_DIR,
          IMPLEMENTER: findModel(stepOf("implement")?.model)?.label ?? "unknown",
          REVIEWER: findModel(stepOf("review")?.model)?.label ?? "nobody (this workflow has no review step)",
          WALKTHROUGH: stepOf("walkthrough") ? JSON.stringify(state.run.rounds, null, 2) : "This workflow has no walkthrough step: nothing was tried on the running app. Say so in the verdict.",
        });
        await addCommits(written);
        if (await collectReport(sandbox.worktreePath)) {
          await publishVideos();
          await state.set("artifactUrl", `/reports/${issueId}/`);
          await finishPhase("report", "done");
        } else {
          await finishPhase("report", "failed", "The reporter wrote no index.html");
        }
      } catch (err) {
        await finishPhase("report", "failed", err instanceof Error ? err.message : String(err));
      }

      // The reporter must not commit. If it did, that code was never tried.
      const untouched = (await head()) === tried;
      if (!untouched) await state.set("outcome", "needs_human");

      await state.end("done");
      // Auto PR is read at the end, so flipping it mid run still counts. A run
      // that still needs a human never opens its PR by itself.
      // "Fix review comments" pushes on its own: the owner asked for push and
      // merge when they sent it. The merge itself waits on the review bot and CI.
      const ship = Boolean(state.run.ship);
      const auto = ship || (await readSettings(dataDir)).autoPr;
      // The PR is already open and seen by the owner; review fixes ship when
      // nothing failed, even with steps left for a human (no web walk yet).
      const goAhead = ship ? shippable && untouched : state.run.outcome === "ready";
      if (auto && goAhead) {
        await state.start("pr");
        try {
          const prUrl = await pushAndOpenPr({ repoRoot, run: state.run });
          await state.set("prUrl", prUrl);
          await finishPhase("pr", "done", ship ? "Fixes pushed, merge waits on the review bot and CI" : "Opened automatically");
          if (ship) {
            const at = new Date().toISOString();
            // The old PR was merged or closed meanwhile: the fixes went to a
            // new one, which the owner has not seen. That one waits for them.
            if (prUrl !== state.run.ship!.prUrl) {
              await state.set("merge", { status: "stopped", reason: `Fixes went to a new PR: ${prUrl}`, at });
            } else {
              const sha = (await exec("git", ["-C", repoRoot, "rev-parse", `refs/heads/${branch}`])).stdout.trim();
              await state.set("merge", { status: "waiting", reason: null, at, sha });
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await state.set("prError", { code: (err as { code?: string }).code ?? "pr_failed", message });
          await finishPhase("pr", "failed", message);
        }
      } else {
        await state.finish(
          "pr",
          "pending",
          auto ? (stepOf("walkthrough") ? "Not opened automatically: it needs your look first" : "Not opened automatically: this workflow has no walkthrough, so it needs your look") : "Waiting for you to push and open the PR",
        );
      }
      console.log(`\nDone (${state.run.outcome}). Inspect with: git log --oneline ${baseBranch}..${branch}`);
    }
  } finally {
    await sandbox.close();
  }
} catch (err) {
  // A stop already wrote the final status; the error is the torn down sandbox.
  if (stopping) process.exit(130);
  // The original error matters more than a failed status write.
  await state.end("failed", err instanceof Error ? err.message : String(err)).catch(() => {});
  throw err;
} finally {
  await bridge?.close().catch(() => {});
  await services?.stop().catch(() => {});
}
