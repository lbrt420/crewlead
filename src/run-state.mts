// Writes <dataDir>/runs/<ISSUE>.json, the file the dashboard reads.
// Each write goes to a temp file first and is renamed into place, so the
// dashboard never reads a half written file.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.mts";
import { roundsOf } from "../public/workflow-rules.js";
import { initialPhases } from "./pipeline.mts";
import { safeGit } from "./lib/safe-git.mts";

// "setup", "pr", or the key of a workflow step ("plan", "review-2", ...).
export type PhaseKey = string;

export interface Workflow {
  id: string;
  name: string;
  fixRounds: number;
  steps: { kind: string; model: string; instructions: string; label?: string }[];
}
export type PhaseStatus = "pending" | "running" | "done" | "failed" | "skipped";
export type RunStatus = "queued" | "running" | "done" | "failed" | "blocked" | "stopped";

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
}

export interface Phase {
  key: PhaseKey;
  label: string;
  status: PhaseStatus;
  // Short model name ("sonnet", "opus", ...) as shown on the dashboard.
  model: string | null;
  agent: string | null;
  // Fix round this phase last ran in (1 = first pass).
  round: number;
  startedAt: string | null;
  finishedAt: string | null;
  summary: string | null;
  tokens: Tokens | null;
}

export interface Check {
  step: string;
  result: "pass" | "fail" | "human";
  evidence: string;
}

export interface WalkRound {
  round: number;
  // The attempt it belongs to; rounds of earlier attempts stay on the run.
  iteration?: number;
  pass: boolean;
  checks: Check[];
  issues: string[];
}

export interface Feedback {
  at: string;
  text: string;
  // The attempt this request started.
  iteration: number;
}

export interface Attempt {
  iteration: number;
  status: RunStatus;
  outcome: Run["outcome"];
  finishedAt: string | null;
  prUrl: string | null;
}

export interface Run {
  id: string;
  title: string;
  scope: string;
  branch: string;
  base: string;
  // The commit the work is measured against, recorded by the host when it
  // made the run's clone. Host checks use this, never the ref name above.
  baseSha?: string | null;
  // The commit the branch was on at the run's last fetch out of the sandbox.
  // The steps checked that one, so only that one is pushed from the dashboard.
  headSha?: string | null;
  status: RunStatus;
  // "ready": walkthrough passed. "needs_human": still failing after the last
  // fix round, or nothing it could check. Null while running.
  outcome: "ready" | "needs_human" | null;
  startedAt: string;
  finishedAt: string | null;
  round: number;
  maxRounds: number;
  plan: string | null;
  // Keys of the steps this attempt leaves out, picked by the lead.
  skip?: string[];
  // What no step has settled yet, over all attempts: see runFlow.
  open?: { unreviewed: boolean; attention: string[] };
  // The run's own copy: editing a workflow never changes a run that uses it.
  workflow: Workflow;
  rounds: WalkRound[];
  phases: Phase[];
  commits: { sha: string; subject: string }[];
  files: { path: string; added: number; removed: number }[];
  prUrl: string | null;
  // Why auto PR did not push: a stable code the dashboard can act on
  // ("sensitive_paths" shows "Push anyway"), plus the message.
  prError: { code: string; message: string } | null;
  // Dashboard path of the report page the reporter agent wrote.
  artifactUrl: string | null;
  // The walkthrough video with voice over, next to the report.
  videoUrl?: string | null;
  webVideoUrl?: string | null;
  error: string | null;
  // "Fix review comments" attempts push and merge by themselves.
  ship?: { pr: number; prUrl: string; threadIds?: string[] } | null;
  // The merge watcher's progress, written by the dashboard server.
  merge?: { status: string; reason?: string | null; at: string; sha?: string } | null;
  // 1 for the first attempt; each change request from the owner adds one.
  iteration: number;
  feedback: Feedback[];
  history: Attempt[];
  // Lets the dashboard tell a live run from one killed by OOM or a reboot,
  // which skip every exit handler.
  pid: number;
}

const now = () => new Date().toISOString();

export class RunState {
  private readonly file: string;
  readonly run: Run;
  // Serialises writes so two quick updates cannot rename out of order.
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly repoRoot: string,
    init: {
      id: string;
      title: string;
      scope: string;
      branch: string;
      base: string;
      workflow: Workflow;
      // A change request continues an earlier run on the same branch.
      carry?: Pick<Run, "iteration" | "feedback" | "history" | "commits" | "rounds" | "files" | "ship" | "plan" | "skip" | "open" | "artifactUrl">;
    },
  ) {
    this.file = path.join(dataDir, "runs", `${init.id}.json`);
    this.run = {
      id: init.id,
      title: init.title,
      scope: init.scope,
      branch: init.branch,
      base: init.base,
      baseSha: null,
      status: "running",
      outcome: null,
      startedAt: now(),
      finishedAt: null,
      round: 1,
      maxRounds: roundsOf(init.workflow, init.carry?.skip),
      skip: init.carry?.skip ?? [],
      open: init.carry?.open ?? { unreviewed: false, attention: [] },
      workflow: init.workflow,
      plan: init.carry?.plan ?? null,
      rounds: init.carry?.rounds ?? [],
      phases: initialPhases(init.workflow, init.carry?.skip) as Phase[],
      commits: init.carry?.commits ?? [],
      files: init.carry?.files ?? [],
      prUrl: null,
      prError: null,
      artifactUrl: init.carry?.artifactUrl ?? null,
      error: null,
      iteration: init.carry?.iteration ?? 1,
      ship: init.carry?.ship ?? null,
      merge: null,
      feedback: init.carry?.feedback ?? [],
      history: init.carry?.history ?? [],
      pid: process.pid,
    };
  }

  start(key: PhaseKey) {
    const p = this.phase(key);
    p.status = "running";
    p.round = this.run.round;
    p.startedAt = now();
    p.finishedAt = null;
    return this.save();
  }

  finish(key: PhaseKey, status: PhaseStatus, summary: string | null = null) {
    const p = this.phase(key);
    p.status = status;
    p.summary = summary;
    // "pending" only attaches a note (the PR waiting on a human): no timing.
    if (status !== "pending") {
      p.startedAt ??= now();
      p.finishedAt = now();
    }
    return this.save();
  }

  addTokens(key: PhaseKey, t: Tokens) {
    const p = this.phase(key);
    p.tokens = {
      input: (p.tokens?.input ?? 0) + t.input,
      output: (p.tokens?.output ?? 0) + t.output,
      cacheRead: (p.tokens?.cacheRead ?? 0) + t.cacheRead,
    };
    return this.save();
  }

  set<K extends "plan" | "outcome" | "prUrl" | "prError" | "artifactUrl" | "videoUrl" | "webVideoUrl" | "round" | "merge" | "open" | "baseSha" | "headSha">(key: K, value: Run[K]) {
    this.run[key] = value;
    return this.save();
  }

  addRound(r: WalkRound) {
    this.run.rounds.push({ ...r, iteration: this.run.iteration });
    return this.save();
  }

  // Commits and changed files come from git on the host, never from what the
  // agent says it did.
  async refreshGit(shas: string[]) {
    this.run.commits = await Promise.all(
      shas.map(async (sha) => ({ sha, subject: await gitOut(this.repoRoot, ["log", "-1", "--no-show-signature", "--format=%s", sha]) })),
    );
    const numstat = await gitOut(this.repoRoot, ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", `${this.run.baseSha ?? this.run.base}...refs/heads/${this.run.branch}`]);
    this.run.files = numstat
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [a, r, ...rest] = line.split("\t");
        return { path: rest.join("\t"), added: Number(a) || 0, removed: Number(r) || 0 };
      });
    return this.save();
  }

  end(status: RunStatus, error: string | null = null) {
    this.run.status = status;
    this.run.error = error;
    this.run.finishedAt = now();
    // A phase left running when the run ends did not finish.
    for (const p of this.run.phases) {
      if (p.status === "running") {
        p.status = status === "done" ? "done" : "failed";
        p.finishedAt = this.run.finishedAt;
      }
    }
    return this.save();
  }

  // For signal handlers: Sandcastle's own handler calls process.exit right
  // after ours returns, so an async write would never land.
  endSync(status: RunStatus, error: string) {
    this.run.status = status;
    this.run.error = error;
    this.run.finishedAt = now();
    for (const p of this.run.phases) {
      if (p.status === "running") {
        p.status = "failed";
        p.finishedAt = this.run.finishedAt;
      }
    }
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.sync.tmp`;
    writeFileSync(tmp, JSON.stringify(this.run, null, 2));
    renameSync(tmp, this.file);
  }

  save(): Promise<void> {
    const snapshot = JSON.stringify(this.run, null, 2);
    const write = this.queue.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, this.file);
    });
    // One failed write (full disk, folder removed) must not block every
    // later write, or the run would stay "running" forever.
    this.queue = write.catch(() => {});
    return write;
  }

  private phase(key: PhaseKey): Phase {
    const p = this.run.phases.find((x) => x.key === key);
    if (!p) throw new Error(`Unknown phase ${key}`);
    return p;
  }
}

// These read commits an agent wrote, so the owner's git settings must not
// start a program over them (see lib/safe-git.mts).
const gitOut = (repoRoot: string, args: string[]): Promise<string> => safeGit(repoRoot, args).catch(() => "");
