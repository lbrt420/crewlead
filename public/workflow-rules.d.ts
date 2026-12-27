// Types for workflow-rules.js, which stays plain JavaScript because the
// browser loads it as it is. The server and the run script import it too.

import type { NamedStep, StepKind, Workflow, WorkflowStep } from "../src/types.mts";

export const MAX_STEPS: number;
export const MAX_FIX_ROUNDS: number;
export const NAME_MAX: number;
export const LABEL_MAX: number;
export const INSTRUCTIONS_MAX: number;
export const CHECK_MODEL_MAX: number;
export const CHECK_NOTE: string;

export const KINDS: Record<StepKind, { label: string; agent: string; once?: boolean; hint: string }>;

/** Why this order cannot work, or null. */
export function orderProblem(steps: readonly { kind: string }[]): string | null;

/** Why this workflow cannot be saved, or null. Takes input nobody checked yet. */
export function workflowProblem(w: unknown, modelIds: readonly string[], providerIds?: readonly string[] | null): string | null;

/** The steps with a unique key, agent name and label each. */
export function namedSteps(steps: readonly WorkflowStep[]): NamedStep[];

/** How often Implement to Walkthrough may run in all. */
export function roundsOf(w: Pick<Workflow, "steps" | "fixRounds">, skip?: readonly string[]): number;

export function stepsLine(w: Pick<Workflow, "steps">): string;
