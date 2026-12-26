// What a workflow may look like. Shared by the server, the run script and the
// editor, so the editor never offers something the server refuses.
//
// Setup always runs first and the pull request comes last: the other steps
// need the sandbox, and the branch must be complete. They are not listed.

export const MAX_STEPS = 10;
export const MAX_FIX_ROUNDS = 2;
export const NAME_MAX = 40;
export const LABEL_MAX = 24;
export const INSTRUCTIONS_MAX = 4000;

export const KINDS = {
  plan: { label: "Plan", agent: "planner", once: true, hint: "Reads the code and writes the approach. Changes nothing." },
  implement: { label: "Implement", agent: "implementer", once: true, hint: "Writes the code and the tests." },
  review: { label: "Review", agent: "reviewer", hint: "Reads the changes and fixes real problems." },
  walkthrough: { label: "Walkthrough", agent: "walker", once: true, hint: "Tries the change on the running app." },
  report: { label: "Report", agent: "reporter", once: true, hint: "Writes a page with the result and screenshots." },
  custom: { label: "Own step", agent: "custom", hint: "Does what you write in its instructions." },
};

/** Why this order cannot work, or null. */
export function orderProblem(steps) {
  const at = (kind) => steps.findIndex((s) => s.kind === kind);
  const implement = at("implement");
  if (implement < 0) return "A workflow needs an Implement step.";
  if (at("plan") > implement) return "Plan has to come before Implement.";
  if (steps.some((s, i) => (s.kind === "review" || s.kind === "walkthrough") && i < implement)) return "Review and Walkthrough need code, so they come after Implement.";
  const report = at("report");
  if (report >= 0 && report !== steps.length - 1) return "Report has to be the last step.";
  return null;
}

/** Why this workflow cannot be saved, or null. */
export function workflowProblem(w, modelIds) {
  if (!w || typeof w.name !== "string" || !w.name.trim()) return "Give the workflow a name.";
  if (w.name.length > NAME_MAX) return `Keep the name under ${NAME_MAX} characters.`;
  if (!Array.isArray(w.steps)) return "A workflow needs steps.";
  if (w.steps.length > MAX_STEPS) return `A workflow can have at most ${MAX_STEPS} steps.`;
  if (!Number.isInteger(w.fixRounds) || w.fixRounds < 0 || w.fixRounds > MAX_FIX_ROUNDS) return `Fix rounds must be 0 to ${MAX_FIX_ROUNDS}.`;
  const seen = new Set();
  for (const s of w.steps) {
    const kind = Object.hasOwn(KINDS, s?.kind) ? KINDS[s.kind] : null;
    if (!kind) return "Unknown step.";
    if (kind.once && seen.has(s.kind)) return `${kind.label} can be in a workflow once.`;
    seen.add(s.kind);
    if (!modelIds.includes(s.model)) return `Pick a model for ${kind.label}.`;
    if (typeof s.instructions !== "string" || s.instructions.length > INSTRUCTIONS_MAX) return `Keep the instructions under ${INSTRUCTIONS_MAX} characters.`;
    if (s.kind !== "custom") continue;
    if (typeof s.label !== "string" || !s.label.trim()) return "Give your own step a name.";
    if (s.label.length > LABEL_MAX) return `Keep the step name under ${LABEL_MAX} characters.`;
    if (!s.instructions.trim()) return `Write what "${s.label.trim()}" should do.`;
  }
  return orderProblem(w.steps);
}

/**
 * The steps with a unique key, agent name and label each. The first of a kind
 * keeps the plain name, which the dashboard and the PR text look for.
 */
export function namedSteps(steps) {
  const count = {};
  return steps.map((s) => {
    const n = (count[s.kind] = (count[s.kind] ?? 0) + 1);
    const { label, agent } = KINDS[s.kind];
    const tail = n > 1 ? `-${n}` : "";
    return { ...s, key: `${s.kind}${tail}`, agent: `${agent}${tail}`, label: s.kind === "custom" ? s.label : n > 1 ? `${label} ${n}` : label };
  });
}

/** How often Implement to Walkthrough may run in all. `skip`: keys this attempt leaves out. */
export const roundsOf = (w, skip = []) => (w.steps.some((s) => s.kind === "walkthrough") && !skip.includes("walkthrough") ? w.fixRounds + 1 : 1);

export const stepsLine = (w) => namedSteps(w.steps).map((s) => s.label).join(", ");
