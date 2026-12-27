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

import type { Phase, PhaseKey, PhaseStatus, Run, RunStatus, Tokens, WalkRound, Workflow } from "./types.mts";

// The shapes live in types.mts; they are still exported from here for the
// modules that have always imported them from the run state.
export type { Attempt, Check, Feedback, Phase, PhaseKey, PhaseStatus, Run, RunStatus, Tokens, WalkRound, Workflow } from "./types.mts";

const now = () => new Date().toISOString();

export class RunState {
  private readonly file: string;
  private readonly repoRoot: string;
  readonly run: Run;
  // Serialises writes so two quick updates cannot rename out of order.
  private queue: Promise<void> = Promise.resolve();

  constructor(
    repoRoot: string,
    init: {
      id: string;
      title: string;
      scope: string;
      branch: string;
      base: string;
      workflow: Workflow;
      // A change request continues an earlier run on the same branch.
      carry?: Pick<Run, "iteration" | "feedback" | "history" | "commits" | "rounds" | "files" | "ship" | "plan" | "skip" | "open" | "artifactUrl"> & { heldCheck?: Run["heldCheck"] };
    },
  ) {
    this.repoRoot = repoRoot;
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
      phases: initialPhases(init.workflow, init.carry?.skip),
      commits: init.carry?.commits ?? [],
      files: init.carry?.files ?? [],
      prUrl: null,
      prError: null,
      // Never carried over: a result is about one attempt's commit.
      check: null,
      heldCheck: init.carry?.heldCheck ?? null,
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

  set<K extends "phoneWait" | "plan" | "outcome" | "prUrl" | "prError" | "check" | "artifactUrl" | "videoUrl" | "webVideoUrl" | "round" | "merge" | "open" | "baseSha" | "headSha">(key: K, value: Run[K]) {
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
    this.run.phoneWait = null;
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
    this.run.phoneWait = null;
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
