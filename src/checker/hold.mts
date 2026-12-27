// When the independent check holds a push. One rule, used by the run at its
// end and by every push from the dashboard: only a clean result that saw the
// whole change, for exactly the commit that goes out, lets a push through.
// Everything else (concerns, unsure, an error, no result) holds it.

import type { CheckResult, RunRecord, WorkflowStep } from "../types.mts";

export const CHECK_HELD_MESSAGE = "The independent check wants you to read this change before it is pushed.";

export const checkStepOf = (run: Pick<RunRecord, "workflow">): WorkflowStep | null => run.workflow?.steps.find((s) => s.kind === "check") ?? null;

const things = (n: number) => `${n} ${n === 1 ? "thing" : "things"}`;

/** Why this result holds the push, as one sentence for the owner. Null: it does not. */
export function holdReason(check: CheckResult): string | null {
  const who = `${check.providerName} ${check.model}`;
  if (check.status === "failed") return `${who} could not finish the check, so nothing was checked: ${check.error ?? "no reason was given"}`;
  if (check.status === "concerns") return `${who} found ${things(check.findings.length)} to read before this is pushed.`;
  if (check.status === "unsure") return `${who} could not tell if this change is fine.`;
  if (!check.complete) return `${who} found nothing, but it was not shown the whole change.`;
  return null;
}

/**
 * Why the push of commit `sha` is held, or null. A result for another commit
 * counts as no result: the branch moved after it was checked.
 */
export function checkHold(run: Pick<RunRecord, "workflow" | "check">, sha: string): string | null {
  if (!checkStepOf(run)) return null;
  const check = run.check;
  if (!check) return "This workflow has an independent check, but it did not run for this attempt.";
  if (check.sha !== sha) return `The independent check read commit ${String(check.sha).slice(0, 9)}, and the branch is now at ${sha.slice(0, 9)}. What it said no longer counts.`;
  return holdReason(check);
}

/** True when the result is about another commit than the one to push: no "push anyway" covers that. */
export const checkIsStale = (run: Pick<RunRecord, "workflow" | "check">, sha: string): boolean => Boolean(checkStepOf(run) && run.check && run.check.sha !== sha);

/** The hold a new attempt inherits: one the owner has not acted on follows the branch. */
export const carriedHold = (prev: Pick<RunRecord, "check" | "heldCheck">): CheckResult | null =>
  prev.check && holdReason(prev.check) ? prev.check : (prev.heldCheck ?? null);

/**
 * An earlier result that held exactly this commit, or null. It stands: asking
 * again until a model says clean would let an attempt with no changes undo it.
 */
export const standingHold = (run: Pick<RunRecord, "heldCheck">, sha: string): CheckResult | null =>
  run.heldCheck && run.heldCheck.sha === sha ? run.heldCheck : null;
