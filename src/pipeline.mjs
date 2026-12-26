// The phases of a run, from its workflow. Shared by the run script and the
// dashboard launcher so a queued run and a running run look the same.

import { namedSteps } from "../public/workflow-rules.js";
import { findModel } from "./models.mjs";

export function initialPhases(workflow) {
  return [
    { key: "setup", label: "Setup" },
    ...namedSteps(workflow.steps),
    { key: "pr", label: "Pull request" },
  ].map(({ key, label, model, agent }) => ({
    key,
    label,
    status: "pending",
    model: findModel(model)?.short ?? null,
    agent: agent ?? null,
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
export function scopeOf(title) {
  const tag = (title.match(/^\[([^\]]+)\]/)?.[1] ?? "").toUpperCase().replace(/[\s_]+/g, " ");
  if (tag === "APP") return "app";
  if (tag === "WEB") return "web";
  if (tag === "BACKEND") return "backend";
  if (tag === "FULL STACK") return "full stack";
  return "unknown";
}
