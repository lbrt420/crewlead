// What the lead can do besides reading code. Claude reaches these over MCP
// (JSON-RPC on a local address with a per chat token). The rule that agents
// only start after the owner's OK is enforced here and in approvePlan, not in
// the prompt: no tool starts a first run.

import { namedSteps, stepsLine } from "../../public/workflow-rules.js";
import { errorText, isRecord, isScope, SCOPES } from "../lib/guards.mts";
import { isPriority, pickLabels, PRIORITIES } from "../lib/issue-text.mts";
import type { WorkflowStore } from "../workflows.mts";
import type { Chat, ChatAction, ChatKind, IssueSummary, Plan, RunnerList, RunRecord, TrackerFields } from "../types.mts";
import { countOwnAttempt } from "./service.mts";
import type { ChatStore } from "./store.mts";

export class ToolError extends Error {}

export const NOTE_MAX = 1000;
interface TextSpec {
  type: "string";
  description: string;
  enum?: readonly string[];
}
interface ListSpec {
  type: "array";
  items: { type: "string" };
  minItems: number;
  maxItems: number;
  description: string;
}
interface InputSchema {
  type: "object";
  properties: Record<string, TextSpec | ListSpec>;
  required: string[];
  additionalProperties: false;
}
interface Tool {
  kinds: ChatKind[];
  description: string;
  inputSchema: InputSchema;
}

const str = (description: string): TextSpec => ({ type: "string", description });
const list = (description: string): ListSpec => ({ type: "array", items: { type: "string" }, minItems: 1, maxItems: 40, description });
const ISSUE_IDS = "Issue ids from list_issues.";
const obj = (properties: InputSchema["properties"], required: string[] = []): InputSchema => ({ type: "object", properties, required, additionalProperties: false });

const TOOLS: Record<string, Tool> = {
  propose_plan: {
    kinds: ["feature"],
    description: "Show the owner a plan card with an OK button. They can start the agents, or only file it as a tracker issue for later. You can do neither yourself. A new plan replaces one that is still waiting.",
    inputSchema: obj(
      {
        title: str("Short title of the work, without a scope tag."),
        scope: { type: "string", enum: SCOPES, description: "Which parts of the product change." },
        summary: str("What the owner reads before saying OK: at most 5 short lines."),
        brief: str("The full task for the agents, in markdown: goal, decisions made with the owner, acceptance steps. They see nothing else of this chat."),
        workflow: str("Name of the workflow that fits, from list_workflows. Left out, it is the owner's default. The owner can change it on the card."),
        issue_id: str("Tracker issue this work is for, only if there is one. The fields below are for a new issue and are ignored with it."),
        priority: { type: "string", enum: PRIORITIES, description: "How urgent the new issue is." },
        labels: list("Labels for the new issue: exactly one from each group issue_fields lists."),
        project: str("Project for the new issue, a name from issue_fields. Left out, it gets the default issue_fields names; if that is none, say in the summary why it has no project."),
        related: list(`Issues about the same area that this one neither waits for nor holds up. ${ISSUE_IDS}`),
        blocked_by: list(`Issues that must land before this one. ${ISSUE_IDS}`),
        blocks: list(`Issues that wait for this one. ${ISSUE_IDS}`),
      },
      ["title", "scope", "summary", "brief"],
    ),
  },
  issue_fields: {
    kinds: ["feature"],
    description: "What a new issue can get, read from the tracker now: priorities, label groups, open projects, and the status, assignee and cycle every issue gets by itself. Call it before propose_plan for work that has no issue yet.",
    inputSchema: obj({}),
  },
  list_workflows: { kinds: ["feature"], description: "The owner's workflows: which steps the agents go through.", inputSchema: obj({}) },
  run_status: {
    kinds: ["feature", "general"],
    description: "The state of a run: step, checks, commits, PR, error. In a feature chat leave run_id out for this feature's run.",
    inputSchema: obj({ run_id: str("Run id.") }),
  },
  list_runs: { kinds: ["general"], description: "All runs, newest first.", inputSchema: obj({}) },
  list_runners: {
    kinds: ["feature", "general"],
    description:
      "What the Runners page shows: dev servers, scripts and emulators running on the owner's computer right now, with folder, branch, ports and start time. No ports or an old start time is a hint that one is forgotten, not proof. guard says why one can not be stopped from a chat: it is this portal, or agents are working in it. Only a general chat can suggest stopping one.",
    inputSchema: obj({}),
  },
  propose_stop_runners: {
    kinds: ["general"],
    description: "Show the owner a card that names these runners, with an OK button. They stop only after the OK; you cannot stop them yourself. Call list_runners first. A new card replaces one that is still waiting.",
    inputSchema: obj({ runner_ids: list("The id of each runner, from list_runners."), reason: str("Why these can go, in at most 2 short lines. Say what you are not sure of.") }, ["runner_ids", "reason"]),
  },
  list_issues: {
    kinds: ["feature", "general"],
    description: "Issues in the tracker, with their status: open ones, ones in progress and finished ones. A query also matches the text of an issue. Search with several different words before filing something new, to find what it overlaps with or depends on.",
    inputSchema: obj({ query: str("Words in the title, or an issue number.") }),
  },
  note_to_agents: {
    kinds: ["feature"],
    description: "Pass a note to this feature's running agents. The next step that starts reads it.",
    inputSchema: obj({ text: str(`The note, at most ${NOTE_MAX} characters.`) }, ["text"]),
  },
  request_changes: {
    kinds: ["feature"],
    description: "Start another attempt on the same branch after the run ended. Use it for what the owner asked for or to finish the agreed plan, never for new work.",
    inputSchema: obj(
      {
        text: str("Exactly what to change or try."),
        steps: list(
          "Names of the only steps this attempt needs, as run_status lists them. Start as late as is reasonable and leave out what adds nothing: only try it again is Walkthrough and Report; a fix is Implement, Review, Walkthrough and Report; Plan only when the approach itself changes. Changed code should be reviewed and tried, or the pull request waits for the owner's look. If the walkthrough finds problems, Implement to Walkthrough run by themselves. Code that was not reviewed yet needs Review, and a step that asked for the owner has to run again once that is settled. Report keeps the owner's page up to date.",
        ),
      },
      ["text", "steps"],
    ),
  },
  stop_run: { kinds: ["feature"], description: "Stop this feature's running agents.", inputSchema: obj({}) },
  start_feature_chat: {
    kinds: ["general"],
    description: "Open a feature chat for work the owner wants done. Its lead starts with your summary.",
    inputSchema: obj({ title: str("Short title."), summary: str("What the owner wants and what was decided so far.") }, ["title", "summary"]),
  },
};

export const toolsFor = (kind: ChatKind) =>
  Object.entries(TOOLS)
    .filter(([, t]) => t.kinds.includes(kind))
    .map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema }));

// What the lead passed, checked against the tool's schema: texts and lists apart.
interface ToolArgs {
  text: Partial<Record<string, string>>;
  lists: Partial<Record<string, string[]>>;
}

function checkArgs(tool: Tool, args: unknown): ToolArgs {
  const { properties, required } = tool.inputSchema;
  const out: ToolArgs = { text: {}, lists: {} };
  for (const [key, spec] of Object.entries(properties)) {
    const v: unknown = isRecord(args) ? args[key] : undefined;
    if (v === undefined || v === null || v === "") {
      if (required.includes(key)) throw new ToolError(`${key} is required`);
      continue;
    }
    if (spec.type === "array") {
      const texts = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length <= 200) : [];
      if (!Array.isArray(v) || !v.length || v.length > spec.maxItems || texts.length !== v.length) throw new ToolError(`${key} must be a list of 1 to ${spec.maxItems} texts`);
      out.lists[key] = [...new Set(texts)];
      continue;
    }
    if (typeof v !== "string") throw new ToolError(`${key} must be text`);
    if (v.length > 20_000) throw new ToolError(`${key} is too long`);
    if (spec.enum && !spec.enum.includes(v)) throw new ToolError(`${key} must be one of: ${spec.enum.join(", ")}`);
    // Invisible characters could hide words from the owner who approves this.
    out.text[key] = v.replace(/\p{Cf}/gu, "").trim();
  }
  return out;
}

// What the independent check said is for the owner alone. A lead can pass
// words on to the agents (request_changes, note_to_agents), so its view of a
// run names the step and nothing of the result: no verdict, no finding, no
// reason, and a held push only as "waiting for the owner".
const OWNER_ONLY = "Shown to the owner only.";
const isCheckPhase = (run: RunRecord, key: string): boolean => namedSteps(run.workflow?.steps ?? []).some((s) => s.kind === "check" && s.key === key);

export function runSummary(run: RunRecord) {
  const heldByCheck = Boolean(run.prError?.check) || run.prError?.code === "check_held";
  return {
    id: run.id,
    title: run.title,
    status: run.status,
    outcome: run.outcome,
    attempt: run.iteration ?? 1,
    round: run.round,
    error: run.error,
    pr: run.prUrl,
    pr_problem: heldByCheck ? "The pull request waits for the owner, who has to read the change first." : (run.prError?.message ?? null),
    steps: (run.phases ?? []).map((p) => {
      if (isCheckPhase(run, p.key)) return { step: p.label, status: p.status === "failed" ? "done" : p.status, summary: p.status === "skipped" || p.status === "pending" ? null : OWNER_ONLY };
      if (p.key === "pr" && heldByCheck) return { step: p.label, status: "pending", summary: "Waiting for the owner" };
      return { step: p.label, status: p.status, summary: p.summary };
    }),
    checks: run.rounds?.at(-1)?.checks ?? [],
    commits: (run.commits ?? []).map((c) => c.subject),
    files_changed: (run.files ?? []).length,
  };
}

// How a new issue is filed, as the lead named it. Refused while a choice the
// owner's settings ask for is missing, so no issue is filed half empty.
async function newIssueFields(deps: ToolDeps, args: ToolArgs, fields: TrackerFields): Promise<Pick<Plan, "priority" | "labels" | "project" | "links">> {
  const priority = args.text.priority;
  if (!isPriority(priority)) throw new ToolError(`priority is required for a new issue: ${PRIORITIES.join(", ")}`);
  let labels: string[];
  try {
    labels = pickLabels(fields.labels, args.lists.labels ?? []);
  } catch (err) {
    throw new ToolError(`${errorText(err)}. See issue_fields.`);
  }
  const wanted = args.text.project;
  const project = wanted ? fields.projects.find((p) => p.name.toLowerCase() === wanted.toLowerCase()) : null;
  if (wanted && !project) throw new ToolError(`There is no open project named "${wanted}". See issue_fields.`);
  const ids = (key: string) => (args.lists[key] ?? []).map((id) => id.toUpperCase());
  const links = { related: ids("related"), blockedBy: ids("blocked_by"), blocks: ids("blocks") };
  const all = Object.values(links).flat();
  const bad = all.find((id) => !deps.issueIdRe.test(id));
  if (bad) throw new ToolError(`${bad} is not a tracker issue id`);
  if (new Set(all).size !== all.length) throw new ToolError("An issue can be linked one way only: related, blocked_by or blocks");
  // The card shows what is filed, so the owner's default is settled here.
  return { priority, labels, project: project?.name ?? fields.project, links };
}

/** What the tools reach the rest of the portal through. */
export interface ToolDeps {
  store: ChatStore;
  workflows: Pick<WorkflowStore, "read" | "find">;
  runs: {
    get(id: string): Promise<RunRecord | null>;
    list(): Promise<RunRecord[]>;
    note(id: string, text: string): Promise<unknown>;
    continue(id: string, text: string, steps: string[]): Promise<Pick<RunRecord, "phases">>;
    stop(id: string): Promise<unknown>;
  };
  runners(): Promise<RunnerList>;
  issues(query: string): Promise<IssueSummary[]>;
  // Null without a tracker: a plan then needs no issue fields.
  issueFields?: (() => Promise<TrackerFields>) | null;
  issueIdRe: RegExp;
  openChat(o: { title: string; text: string }): Promise<Chat>;
  newId(): string;
}

/** `name` and `rawArgs` are whatever the lead sent. */
export async function callTool(deps: ToolDeps, chatId: string, name: unknown, rawArgs: unknown): Promise<string> {
  const chat = await deps.store.get(chatId);
  const tool = typeof name === "string" && Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!chat || !tool || !tool.kinds.includes(chat.kind)) throw new ToolError(`No tool ${String(name)}`);
  const args = checkArgs(tool, rawArgs);
  // checkArgs refused a call without its required arguments, so this never throws for those.
  const need = (key: string): string => {
    const v = args.text[key];
    if (v === undefined) throw new ToolError(`${key} is required`);
    return v;
  };

  if (name === "list_workflows") {
    const { workflows, defaultId } = await deps.workflows.read();
    return JSON.stringify(workflows.map((w) => ({ name: w.name, default: w.id === defaultId, steps: stepsLine(w) })));
  }
  if (name === "propose_plan") {
    const workflow = await deps.workflows.find(args.text.workflow ?? null).catch(() => {
      throw new ToolError("There is no workflow with that name. See list_workflows.");
    });
    const issueId = args.text.issue_id?.toUpperCase() ?? null;
    if (issueId && !deps.issueIdRe.test(issueId)) throw new ToolError("issue_id is not a tracker issue id");
    const scope = need("scope");
    if (!isScope(scope)) throw new ToolError(`scope must be one of: ${SCOPES.join(", ")}`);
    // An issue that exists keeps its own fields.
    // A changed plan for the issue this chat filed keeps what was filed, in
    // case that issue is deleted and this plan has to be filed in its place.
    const kept = ({ priority, labels, project, links }: Plan) => (priority ? { priority, labels, project, links } : {});
    const fields = issueId ? {} : chat.filed ? kept(chat.filed) : deps.issueFields ? await newIssueFields(deps, args, await deps.issueFields()) : {};
    const plan: Plan = {
      ...fields,
      id: deps.newId(),
      title: need("title").slice(0, 160),
      scope,
      summary: need("summary"),
      brief: need("brief"),
      issueId,
      workflowId: workflow.id,
      status: "waiting",
    };
    await deps.store.update(chatId, (c) => {
      if (c.runId) throw new ToolError("This feature already has a run. Use request_changes, or suggest a new feature chat for new work.");
      // Filed before: the new plan is still about that issue.
      if (!plan.issueId && c.filed) Object.assign(plan, { issueId: c.filed.issueId, issueUrl: c.filed.issueUrl });
      c.plan = plan;
      c.title = plan.title;
    });
    await deps.store.add(chatId, { role: "plan", planId: plan.id, text: plan.summary });
    return "The plan card is on the owner's screen. End your turn now and wait for their answer.";
  }
  if (name === "issue_fields") {
    if (!deps.issueFields) throw new ToolError("No issue tracker is set up");
    return JSON.stringify(await deps.issueFields(), null, 1);
  }
  if (name === "run_status") {
    const id = chat.kind === "feature" ? chat.runId : args.text.run_id?.toUpperCase();
    if (!id) throw new ToolError(chat.kind === "feature" ? "No agents have started for this feature yet" : "run_id is required");
    const run = await deps.runs.get(id);
    if (!run) throw new ToolError(`No run ${id}`);
    return JSON.stringify(runSummary(run), null, 1);
  }
  if (name === "list_runs") {
    return JSON.stringify((await deps.runs.list()).slice(0, 40).map(({ id, title, status, outcome, prUrl }) => ({ id, title, status, outcome, prUrl })));
  }
  if (name === "list_runners") {
    const { supported, runners } = await deps.runners();
    if (!supported) throw new ToolError("Runners can only be listed on Linux");
    return JSON.stringify({
      now: new Date().toISOString(),
      runners,
    });
  }
  if (name === "propose_stop_runners") {
    const byId = new Map((await deps.runners()).runners.map((r) => [r.id, r]));
    const runners = (args.lists.runner_ids ?? []).map((id) => {
      const r = byId.get(id);
      if (!r) throw new ToolError(`No runner ${id} is running now. Call list_runners again.`);
      if (r.guard) throw new ToolError(`${r.label} can not be stopped from a chat: ${r.guard === "portal" ? "it is this portal" : "agents are working in it. The owner can stop that run"}.`);
      return r;
    });
    const action: ChatAction = { id: deps.newId(), type: "stop_runners", runners, status: "waiting" };
    await deps.store.update(chatId, (c) => void (c.action = action));
    // The list comes from the system, not from the lead, so the card can not
    // name one thing and stop another.
    await deps.store.add(chatId, { role: "action", actionId: action.id, text: need("reason"), runners });
    return "The card is on the owner's screen. Nothing has stopped yet. End your turn now and wait for their answer.";
  }
  if (name === "list_issues") return JSON.stringify((await deps.issues(args.text.query ?? "")).slice(0, 40));
  if (name === "start_feature_chat") {
    const opened = await deps.openChat({ title: need("title").slice(0, 160), text: need("summary") });
    await deps.store.add(chatId, { role: "link", chatId: opened.id, text: opened.title });
    return "Opened. The owner sees a link to it here.";
  }
  const runId = chat.runId;
  if (!runId) throw new ToolError("No agents have started for this feature yet");
  if (name === "note_to_agents") {
    const note = need("text");
    // Cut short it would lose words nobody knows are missing.
    if (note.length > NOTE_MAX) throw new ToolError(`Keep the note under ${NOTE_MAX} characters`);
    await deps.runs.note(runId, note);
    return "Noted. The next step that starts reads it.";
  }
  if (name === "request_changes") {
    const run = await deps.runs.get(runId);
    // Stopped by the owner: only their word starts it again.
    const spokeSince = Boolean(chat.spokeAt && run?.finishedAt && chat.spokeAt > run.finishedAt);
    if (run?.status === "stopped" && chat.leadStopped !== run.startedAt && !spokeSince) {
      throw new ToolError("The owner stopped these agents. Ask them before starting again.");
    }
    // Held by the independent check: the findings are for the owner, so only
    // their word starts another attempt.
    if (run && (run.prError?.check || run.prError?.code === "check_held") && !spokeSince) {
      throw new ToolError("This run waits for the owner. Ask them before starting again.");
    }
    const next = await countOwnAttempt(deps.store, chatId, () => deps.runs.continue(runId, need("text"), args.lists.steps ?? []));
    const labels = (skipped: boolean) => (next.phases ?? []).filter((p) => p.agent && (p.status === "skipped") === skipped).map((p) => p.label).join(", ") || "none";
    return `A new attempt started. Steps: ${labels(false)}. Left out: ${labels(true)}. Tell the owner where it starts. You will be told when it ends.`;
  }
  const run = await deps.runs.get(runId);
  await deps.runs.stop(runId);
  await deps.store.update(chatId, (c) => void (c.leadStopped = run?.startedAt));
  return "Stopping.";
}

// One JSON-RPC message in, the answer out (null for a notification).
export async function handleRpc(deps: ToolDeps, chatId: string, raw: unknown) {
  const msg = isRecord(raw) ? raw : {};
  if (typeof msg.method !== "string") return { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32600, message: "Invalid request" } };
  if (msg.id === undefined) return null;
  const params = isRecord(msg.params) ? msg.params : {};
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") {
    return ok({
      protocolVersion: params.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "crewlead", version: "1" },
    });
  }
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") {
    const chat = await deps.store.get(chatId);
    return ok({ tools: chat ? toolsFor(chat.kind) : [] });
  }
  if (msg.method === "tools/call") {
    try {
      return ok({ content: [{ type: "text", text: await callTool(deps, chatId, params.name, params.arguments) }] });
    } catch (err) {
      // Refusals ("agents busy") go to the lead as text, so it can say so.
      return ok({ content: [{ type: "text", text: errorText(err) }], isError: true });
    }
  }
  return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
}
