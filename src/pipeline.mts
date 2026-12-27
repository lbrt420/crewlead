// The phases of a run, from its workflow. Shared by the run script and the
// dashboard launcher so a queued run and a running run look the same.

import { namedSteps } from "../public/workflow-rules.js";
import { findModel } from "./models.mts";
import { providerName } from "./checker/providers.mts";
import type { OpenWork, Phase, Workflow } from "./types.mts";

const checkBadge = (provider?: string, model?: string): string | null => (model ? `${providerName(provider)} ${model}` : null);

// An earlier attempt left code that works enough to build on. A blocked or
// stopped first attempt left nothing.
export const wasBuilt = ({ commits, history }: { commits?: readonly unknown[]; history?: readonly { status: string }[] }): boolean => (commits?.length ?? 0) > 0 && (history ?? []).some((h) => h.status === "done");

/** What an attempt left open. Runs from before this was saved get a careful guess. */
export const openOf = (run: { open?: OpenWork; status: string; commits?: readonly unknown[]; phases?: readonly { key: string; status: string }[] }): OpenWork =>
  run.open ?? {
    unreviewed: run.status !== "done" && (run.commits?.length ?? 0) > 0,
    attention: (run.phases ?? []).filter((p) => p.key.startsWith("custom") && p.status === "failed").map((p) => p.key),
  };

/**
 * The steps a new attempt leaves out, as keys. `wanted` names the steps it
 * needs; without it everything runs but a plan that is there already.
 */
export function stepsToSkip(workflow: Pick<Workflow, "steps">, wanted: readonly string[] | null | undefined, { built, plan }: { built: boolean; plan?: string | null }): string[] {
  const steps = namedSteps(workflow.steps);
  if (!wanted) return built && plan ? steps.filter((s) => s.kind === "plan").map((s) => s.key) : [];
  const keep = new Set<string>();
  for (const name of wanted) {
    const word = name.trim().toLowerCase();
    // These two always run; naming them asks for nothing.
    if (word === "setup" || word === "pull request") continue;
    const step = steps.find((s) => s.label.toLowerCase() === word || s.key === word);
    if (!step) throw new Error(`This run has no step "${name}". Its steps: ${steps.map((s) => s.label).join(", ")}.`);
    keep.add(step.key);
  }
  if (!keep.size) throw new Error(`Name at least one step: ${steps.map((s) => s.label).join(", ")}.`);
  if (!built && !keep.has("implement")) throw new Error("No attempt finished building this yet, so Implement has to run.");
  // The independent check judges the commit of this attempt, so no attempt leaves it out.
  return steps.filter((s) => !keep.has(s.key) && s.kind !== "check").map((s) => s.key);
}

export function initialPhases(workflow: Pick<Workflow, "steps">, skip: readonly string[] = []): Phase[] {
  const rows: { key: string; label: string; kind?: string; model?: string; provider?: string; agent?: string }[] = [
    { key: "setup", label: "Setup" },
    ...namedSteps(workflow.steps),
    { key: "pr", label: "Pull request" },
  ];
  return rows.map(({ key, label, kind, model, provider, agent }) => ({
    key,
    label,
    status: skip.includes(key) ? "skipped" : "pending",
    model: kind === "check" ? checkBadge(provider, model) : (findModel(model)?.short ?? null),
    // The check is no agent: it has no feed and no log, and a lead never lists it as a step to run.
    agent: kind === "check" ? null : (agent ?? null),
    round: 1,
    startedAt: null,
    finishedAt: null,
    summary: null,
    tokens: null,
  }));
}

// "[APP] ...", "[WEB] ...", "[BACKEND] ...", "[FULL STACK] ..." decide what
// the walkthrough can check. Stage 1 only runs backend walkthroughs; app and
// web steps are listed for a human.
export function scopeOf(title: string): string {
  const tag = (title.match(/^\[([^\]]+)\]/)?.[1] ?? "").toUpperCase().replace(/[\s_]+/g, " ");
  if (tag === "APP") return "app";
  if (tag === "WEB") return "web";
  if (tag === "BACKEND") return "backend";
  if (tag === "FULL STACK") return "full stack";
  return "unknown";
}
