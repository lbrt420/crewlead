// The owner's workflows, in <dataDir>/workflows.json. Read fresh on every use.

import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { workflowProblem } from "../public/workflow-rules.js";
import { PROVIDER_IDS } from "./checker/providers.mts";
import { MODEL_IDS } from "./models.mts";
import { errorCode, isRecord, isWorkflow, isWorkflowFile } from "./lib/guards.mts";
import type { StepKind, Workflow, WorkflowFile, WorkflowStep } from "./types.mts";

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const step = (kind: StepKind, model: string): WorkflowStep => ({ kind, model, instructions: "" });

export const FULL_FEATURE: Workflow = {
  id: "full-feature",
  name: "Full feature",
  fixRounds: 2,
  // The walkthrough follows a list and the report writes up what happened.
  steps: [step("plan", OPUS), step("implement", OPUS), step("review", OPUS), step("walkthrough", SONNET), step("report", SONNET)],
};
const QUICK_FIX: Workflow = { id: "quick-fix", name: "Quick fix", fixRounds: 0, steps: [step("implement", OPUS), step("review", OPUS)] };
const MAX_WORKFLOWS = 30;

export class WorkflowError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class WorkflowStore {
  file: string;
  queue: Promise<unknown>;
  // Why a workflow cannot use this checker provider yet (no key saved), or null.
  providerProblem: (id: string) => Promise<string | null>;
  constructor(dir: string, { providerProblem = async () => null }: { providerProblem?: (id: string) => Promise<string | null> } = {}) {
    this.providerProblem = providerProblem;
    this.file = path.join(dir, "workflows.json");
    // One change at a time: two quick saves must not drop one another.
    this.queue = Promise.resolve();
  }

  async read(): Promise<WorkflowFile> {
    const raw = await readFile(this.file, "utf8").catch((err: unknown) => {
      if (errorCode(err) === "ENOENT") return null;
      throw err;
    });
    if (raw === null) return { workflows: [FULL_FEATURE, QUICK_FIX], defaultId: FULL_FEATURE.id };
    try {
      const data: unknown = JSON.parse(raw);
      // Every step is checked too: a run would otherwise meet an unknown kind halfway.
      if (isWorkflowFile(data)) return data;
    } catch {
      // Falls through: never overwrite the owner's file with the defaults.
    }
    throw new WorkflowError(500, "workflows_unreadable", `${this.file} is damaged. Repair or remove it.`);
  }

  /** The one with this id or name, or the default without one. */
  async find(wanted?: string | null): Promise<Workflow> {
    const { workflows, defaultId } = await this.read();
    const id = wanted ?? defaultId;
    const found = workflows.find((w) => w.id === id) ?? workflows.find((w) => w.name.toLowerCase() === String(id).toLowerCase());
    if (!found) throw new WorkflowError(404, "workflow_not_found", "This workflow no longer exists. Pick another one.");
    return found;
  }

  change<T>(fn: (data: WorkflowFile) => T): Promise<T> {
    const next = this.queue.then(async () => {
      const data = structuredClone(await this.read());
      const out = fn(data);
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2));
      await rename(tmp, this.file);
      return out;
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /** `raw` is a request body: nothing in it is trusted until workflowProblem passed it. */
  async save(raw: unknown): Promise<Workflow> {
    const input = isRecord(raw) ? raw : {};
    const id = typeof input.id === "string" ? input.id : null;
    const draft = {
      id,
      // Counts the saves, so a device with an older copy cannot overwrite.
      rev: (typeof input.rev === "number" && Number.isInteger(input.rev) ? input.rev : 0) + 1,
      name: typeof input.name === "string" ? input.name.trim() : "",
      fixRounds: input.fixRounds,
      steps: Array.isArray(input.steps)
        ? input.steps.map((step: unknown) => {
            const s = isRecord(step) ? step : {};
            return {
              kind: s.kind,
              model: s.kind === "check" && typeof s.model === "string" ? s.model.trim() : s.model,
              instructions: typeof s.instructions === "string" ? s.instructions.trim() : "",
              ...(s.kind === "custom" ? { label: typeof s.label === "string" ? s.label.trim() : "" } : {}),
              ...(s.kind === "check" ? { provider: s.provider } : {}),
            };
          })
        : null,
    };
    const problem = workflowProblem(draft, MODEL_IDS, PROVIDER_IDS);
    if (problem) throw new WorkflowError(400, "bad_workflow", problem);
    // A new workflow gets its id below. workflowProblem passed the rest, and
    // this check says so to the compiler without taking its word for it.
    const w = { ...draft, id: id ?? "" };
    if (!isWorkflow(w)) throw new WorkflowError(400, "bad_workflow", "Unknown step.");
    // A check that cannot reach its provider holds every push of every run: better said now.
    const provider = w.steps.find((s) => s.kind === "check")?.provider;
    const missing = typeof provider === "string" ? await this.providerProblem(provider) : null;
    if (missing) throw new WorkflowError(409, "checker_not_ready", missing);
    return this.change((data) => {
      if (data.workflows.some((o) => o.id !== id && o.name.toLowerCase() === w.name.toLowerCase())) {
        throw new WorkflowError(409, "name_taken", `There is already a workflow called ${w.name}.`);
      }
      if (id) {
        const at = data.workflows.findIndex((o) => o.id === id);
        if (at < 0) throw new WorkflowError(404, "workflow_not_found", "This workflow was deleted on another device.");
        if ((data.workflows[at]?.rev ?? 0) !== (w.rev ?? 1) - 1) {
          throw new WorkflowError(409, "workflow_changed", "This workflow was changed on another device. Save again to replace that version, or undo to see it.");
        }
        data.workflows[at] = w;
        return w;
      }
      if (data.workflows.length >= MAX_WORKFLOWS) throw new WorkflowError(409, "too_many", `There can be ${MAX_WORKFLOWS} workflows. Delete one first.`);
      const created: Workflow = { ...w, id: `w-${randomBytes(6).toString("hex")}` };
      data.workflows.push(created);
      return created;
    });
  }

  remove(id: string): Promise<void> {
    return this.change((data) => {
      if (id === data.defaultId) throw new WorkflowError(409, "is_default", "This is the default. Make another one the default first.");
      const left = data.workflows.filter((w) => w.id !== id);
      if (left.length === data.workflows.length) throw new WorkflowError(404, "workflow_not_found", "This workflow is already gone.");
      data.workflows = left;
    });
  }

  makeDefault(id: string): Promise<void> {
    return this.change((data) => {
      if (!data.workflows.some((w) => w.id === id)) throw new WorkflowError(404, "workflow_not_found", "This workflow no longer exists.");
      data.defaultId = id;
    });
  }
}
