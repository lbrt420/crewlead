// The order a run works in: the steps of its workflow, with Implement to
// Walkthrough repeating while the walkthrough finds problems. Knows nothing
// about sandboxes, so the tests can run every path.

import { asList, isRecord } from "./lib/guards.mts";
import type { Check, NamedStep, OpenWork, PhaseStatus, StepKind, WalkResult, WalkRound } from "./types.mts";

const isKind = (kind: StepKind) => (s: NamedStep) => s.kind === kind;

// The last prose paragraph an agent prints is its verdict.
export function lastParagraph(stdout: string, max = 600): string | null {
  const text = stdout
    .replace(/<promise>COMPLETE<\/promise>/g, "")
    .replace(/<(plan|walkthrough|attention)>[\s\S]*?<\/\1>/g, "")
    .trim();
  const para = text.split(/\n\s*\n/).filter((p) => p.trim()).pop()?.trim();
  if (!para) return null;
  return para.length > max ? `${para.slice(0, max - 1)}…` : para;
}

const lastTag = (stdout: string, tag: string): string | null => [...stdout.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].pop()?.[1]?.trim() || null;

/** { pass, checks, issues } or null when the walker gave nothing readable. */
export function parseWalkthrough(stdout: string): WalkResult | null {
  const raw = lastTag(stdout, "walkthrough");
  if (!raw) return null;
  try {
    // An agent wrote this: nothing about its shape is taken for granted.
    const parsed: unknown = JSON.parse(raw);
    const j = isRecord(parsed) ? parsed : {};
    const checks = asList(j.checks)
      // A check without a name still counts: dropping a failed one would pass.
      .map((c) => (isRecord(c) ? c : {}))
      .map((c): Check => ({
        step: (typeof c.step === "string" && c.step.trim() ? c.step : "Unnamed check").slice(0, 300),
        result: c.result === "pass" || c.result === "human" ? c.result : "fail",
        evidence: String(c.evidence ?? "").slice(0, 600),
      }));
    const issues = asList(j.issues).map((i) => String(i).slice(0, 600));
    // Nothing was tried, so there is no result to trust.
    if (!checks.length && !issues.length) return null;
    // Trust the checks over the agent's own pass flag.
    return { pass: !checks.some((c) => c.result === "fail") && issues.length === 0, checks, issues };
  } catch {
    return null;
  }
}

function roundTask({ round, fixRounds, fixList, continuing, builtBefore, hasPlan }: { round: number; fixRounds: number; fixList: string[]; continuing: boolean; builtBefore: boolean; hasPlan: boolean }): string {
  const how = hasPlan ? " following the plan" : "";
  if (round > 1) {
    return `Fix round ${round - 1} of ${fixRounds}. The walkthrough tried the branch and found these problems. Fix each one, with a test where it fits:\n${fixList.map((i) => `- ${i}`).join("\n")}`;
  }
  if (!continuing) return `First pass: implement the issue${how}.`;
  if (!builtBefore) {
    return `No earlier attempt finished building this issue (it was blocked, stopped or failed before its code was done). Implement the issue${how}, and include every change request in "The owner's change requests" (an answer to a question the earlier attempt asked counts as one).`;
  }
  return `The issue was implemented in an earlier attempt and is on this branch. The owner read the report and asked for changes (see "The owner's change requests", the NEW one). Make exactly those changes${how}. If the request needs no code change (for example only a new walkthrough), commit nothing and say so in one line.`;
}

/** What runFlow needs done; the run script does it in a sandbox, the tests in memory. */
export interface FlowActions {
  setRound(n: number): unknown;
  run(step: NamedStep, args: Record<string, string>): Promise<{ stdout: string; commits: number }>;
  finish(step: NamedStep, status: PhaseStatus, summary: string | null): unknown;
  setPlan(text: string | null): unknown;
  addFinding(step: NamedStep, text: string): unknown;
  addRound(result: WalkRound): unknown;
  setOpen(open: OpenWork): unknown;
}

export interface FlowOptions {
  steps: NamedStep[];
  fixRounds: number;
  continuing?: boolean;
  builtBefore?: boolean;
  skip?: string[];
  open?: OpenWork;
  act: FlowActions;
}

/**
 * Returns { blocked, ready, shippable }.
 *   ready: tried on the running app, all passed, and nothing changed since.
 *   shippable: the same, but steps left for a human are fine.
 *
 * skip: keys of steps this attempt does not need. A failed walkthrough still
 * sends the work through all of Implement to Walkthrough: that is new code.
 *
 * open: what earlier attempts left open, kept through act.setOpen(open):
 *   unreviewed: code no review step has read, attention: keys of steps that
 *   asked for the owner. Leaving a step out never settles what it left open.
 */
export async function runFlow({ steps, fixRounds, continuing = false, builtBefore = false, skip = [], open = { unreviewed: false, attention: [] }, act }: FlowOptions): Promise<{ blocked: string | null; ready: boolean; shippable: boolean }> {
  const skips = (step: NamedStep) => skip.includes(step.key);
  // The report and the independent check run after the branch's last fetch, in the run script.
  const work = steps.filter((s) => s.kind !== "report" && s.kind !== "check");
  const first = work.findIndex(isKind("implement"));
  const walkAt = work.findIndex(isKind("walkthrough"));
  const end = walkAt < 0 ? work.length : walkAt + 1;
  const walks = walkAt >= 0 && !skips(work[walkAt]);
  const rounds = walks ? fixRounds + 1 : 1;
  const hasPlan = work.some((s) => s.kind === "plan" && !skips(s));
  // Steps that asked for the owner. A later round may settle it.
  const attention = new Set(open.attention);
  let unreviewed = open.unreviewed && work.some(isKind("review"));
  const saveOpen = () => act.setOpen({ unreviewed, attention: [...attention] });

  // Marked before the step runs: one stopped halfway may have committed.
  async function runStep(step: NamedStep, args: Record<string, string>) {
    const at = work.indexOf(step);
    const before = unreviewed;
    const reviewable = step.kind !== "review" && work.some(isKind("review")) && ((walkAt >= 0 && at >= walkAt) || work.slice(at + 1).some(isKind("review")));
    if (reviewable && !before) {
      unreviewed = true;
      await saveOpen();
    }
    const result = await act.run(step, args);
    const after = step.kind === "review" ? false : before || (reviewable && result.commits > 0);
    if (after !== unreviewed) {
      unreviewed = after;
      await saveOpen();
    }
    return result;
  }

  async function other(step: NamedStep): Promise<number> {
    const { stdout, commits } = await runStep(step, {});
    const flag = step.kind === "custom" ? lastTag(stdout, "attention") : null;
    if (flag) attention.add(step.key);
    else attention.delete(step.key);
    if (step.kind === "custom") await saveOpen();
    const verdict = lastParagraph(stdout, step.kind === "custom" ? 2000 : 600);
    const finding = flag ?? verdict;
    if (step.kind === "custom" && finding) await act.addFinding(step, finding);
    await act.finish(step, flag ? "failed" : "done", (flag ?? verdict)?.slice(0, 600) ?? null);
    return commits;
  }

  async function plan(step: NamedStep) {
    const { stdout } = await act.run(step, {});
    const text = lastTag(stdout, "plan");
    await act.setPlan(text);
    await act.finish(step, text ? "done" : "failed", text ? null : lastParagraph(stdout));
  }

  for (const step of work.slice(0, first)) if (!skips(step)) await (step.kind === "plan" ? plan(step) : other(step));

  let fixList: string[] = [];
  let walk: WalkResult | null = null;
  let blocked: string | null = null;
  let complete = false;
  // Commits made after the running app was tried.
  let changedSince = 0;

  rounds: for (let round = 1; round <= rounds; round++) {
    await act.setRound(round);
    walk = null;
    changedSince = 0;
    for (const step of work.slice(first, end)) {
      if (round === 1 && skips(step)) continue;
      if (step.kind === "implement") {
        const { stdout, commits } = await runStep(step, { ROUND_TASK: roundTask({ round, fixRounds, fixList, continuing, builtBefore, hasPlan }) });
        const said = lastParagraph(stdout);
        // A change request that needs no code ("walk it again on the phone")
        // goes on with the code built earlier.
        if (commits || (round === 1 && continuing && builtBefore)) {
          await act.finish(step, "done", said ?? (commits ? null : "No code change needed for this request"));
          continue;
        }
        const why = said ?? "The implementer made no commit";
        // Code from earlier rounds stays; the open problem goes to a human
        // with a report instead of being thrown away.
        if (round === 1) blocked = why;
        await act.finish(step, "failed", round === 1 ? why : `No fix committed: ${why}`);
        break rounds;
      }
      if (step.kind !== "walkthrough") {
        await other(step);
        continue;
      }
      const { stdout, commits } = await runStep(step, {});
      changedSince += commits;
      walk = parseWalkthrough(stdout);
      if (!walk) {
        await act.finish(step, "failed", "The walkthrough gave no readable result");
        await act.addRound({ round, pass: false, checks: [], issues: ["No readable walkthrough result"] });
        break rounds;
      }
      await act.addRound({ round, ...walk });
      const { checks } = walk;
      const n = (r: Check["result"]) => checks.filter((c) => c.result === r).length;
      await act.finish(step, walk.pass ? "done" : "failed", `${n("pass")} passed, ${n("fail")} failed, ${n("human")} for a human`);
      if (!walk.pass) {
        fixList = walk.issues.length ? walk.issues : checks.filter((c) => c.result === "fail").map((c) => `${c.step}: ${c.evidence}`);
      }
    }
    if (!walks || walk?.pass) {
      complete = true;
      break;
    }
  }

  // What comes after the walkthrough builds on a change that works.
  for (const step of work.slice(end)) {
    if (skips(step)) continue;
    if (complete) changedSince += await other(step);
    else await act.finish(step, "skipped", null);
  }

  const shippable = Boolean(walk?.pass) && !changedSince && !unreviewed && !attention.size;
  // A step left for a human means a person must look before the PR.
  const ready = shippable && Boolean(walk?.checks.some((c) => c.result === "pass")) && !walk?.checks.some((c) => c.result === "human");
  return { blocked, ready, shippable };
}
