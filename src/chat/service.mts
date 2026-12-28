// The owner's side of the chats: open, talk, answer the plan. Also tells the
// lead when its run ends.

import { randomUUID } from "node:crypto";
import { errorCode } from "../lib/guards.mts";
import type { Chat, ChatAction, ChatKind, ChatMessage, Plan, RunRecord, Scope, StopOutcome } from "../types.mts";
import type { LeadEngine } from "./engine.mts";
import type { ChatStore } from "./store.mts";
import { ToolError } from "./tools.mts";

export class ChatError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const MESSAGE_MAX = 8000;
const SCOPE_TAG: Record<Scope, string> = { backend: "BACKEND", web: "WEB", app: "APP", "full stack": "FULL STACK" };
const ENDED = new Set(["done", "failed", "blocked", "stopped"]);

const ISSUE_TEXT_MAX = 30_000;

const attemptKey = (run: RunRecord) => `${run.id}@${run.startedAt}`;
const taggedTitle = (plan: Plan) => `[${SCOPE_TAG[plan.scope]}] ${plan.title}`;

const OUTCOME: Record<StopOutcome, string> = {
  stopped: "Stopped",
  gone: "Had already ended",
  still_running: "Did not end when asked",
  portal: "Left alone, it is this portal",
  agents: "Left alone, agents are working in it",
};

function stopReport({ runners, outcome = {} }: ChatAction): string {
  return Object.entries(OUTCOME)
    .map(([key, words]): [string, string[]] => [words, runners.filter((r) => outcome[r.id] === key).map((r) => `${r.label}${r.folder ? ` (${r.folder})` : ""}`)])
    .filter(([, names]) => names.length)
    .map(([words, names]) => `${words}: ${names.join(", ")}`)
    .join(". ");
}

function clean(text: unknown): string {
  const t = typeof text === "string" ? text.trim() : "";
  if (!t) throw new ChatError(400, "empty_message", "Write a message first");
  if (t.length > MESSAGE_MAX) throw new ChatError(400, "message_too_long", `Keep it under ${MESSAGE_MAX} characters`);
  return t;
}

/** What a plan the owner approved asks the launcher for. */
export interface PlanRun {
  issueId: string | null;
  title: string;
  scope: Scope;
  workflowId: string | null;
  brief?: string;
  briefOnly?: boolean;
}

export interface IssueToFile extends Pick<Plan, "priority" | "labels" | "project" | "links"> {
  id: string;
  title: string;
  description: string;
  scope: Scope;
}

export interface FiledIssue {
  id: string;
  url: string;
  // What the tracker holds, read back after filing.
  filedAs?: string;
  // What was asked for and is not on the issue.
  missing?: string[];
}

export interface ChatServiceOptions {
  store: ChatStore;
  engine: Pick<LeadEngine, "say">;
  startRun: (o: PlanRun) => Promise<{ id: string }>;
  stopRunners?: ((ids: string[]) => Promise<Record<string, StopOutcome>>) | null;
  fileIssue?: ((o: IssueToFile) => Promise<FiledIssue>) | null;
  settled?: (run: RunRecord) => boolean;
  issueText?: (runId: string) => Promise<string | null>;
}

export class ChatService {
  store: ChatStore;
  engine: Pick<LeadEngine, "say">;
  startRun: ChatServiceOptions["startRun"];
  stopRunners: NonNullable<ChatServiceOptions["stopRunners"]> | null;
  fileIssue: NonNullable<ChatServiceOptions["fileIssue"]> | null;
  settled: (run: RunRecord) => boolean;
  issueText: (runId: string) => Promise<string | null>;
  answering: Set<string>;
  leading: Promise<unknown>;

  // startRun({ issueId, title, scope, workflowId, brief }) starts the agents and returns the run.
  // fileIssue(o) files it in the tracker and returns { id, url }, with what
  // the tracker then held. Null when there is no tracker.
  // settled(run): its process is gone, so its PR and cleanup are finished too.
  // stopRunners(ids) ends programs on this computer and returns { id: outcome }.
  // issueText(runId): the task the agents of a run got, or null.
  constructor({ store, engine, startRun, stopRunners = null, fileIssue = null, settled = () => true, issueText = async () => null }: ChatServiceOptions) {
    this.store = store;
    this.engine = engine;
    this.startRun = startRun;
    this.stopRunners = stopRunners;
    this.fileIssue = fileIssue;
    this.settled = settled;
    this.issueText = issueText;
    this.answering = new Set();
    this.leading = Promise.resolve();
  }

  // kind and text may come straight from a request body.
  async open({ kind = "feature", title, text }: { kind?: unknown; title?: string; text: unknown }): Promise<Chat> {
    if (kind !== "feature" && kind !== "general") throw new ChatError(400, "bad_kind", "Unknown chat kind");
    const first = clean(text);
    const line = first.split("\n")[0];
    const chat = await this.store.create({ kind, title: title || (line.length > 60 ? `${line.slice(0, 59)}…` : line) });
    await this.engine.say(chat.id, { role: "you", text: first });
    return chat;
  }

  async send(id: string, text: unknown): Promise<ChatMessage> {
    const t = clean(text);
    if (!(await this.store.get(id))) throw new ChatError(404, "chat_not_found", "This chat is gone");
    // The owner is back in the loop, so the lead may try again by itself.
    await this.store.update(id, (c) => {
      c.ownAttempts = 0;
      c.spokeAt = new Date().toISOString();
    });
    return this.engine.say(id, { role: "you", text: t });
  }

  // Agents that started straight from an issue: their lead reads it and speaks
  // first.
  async runStarted(run: RunRecord): Promise<Chat> {
    const { chat } = await this.leadOf(run);
    await this.store.update(chat.id, (c) => void (c.ownAttempts = 0));
    await this.engine.say(chat.id, { role: "event", runId: run.id, text: `Agents started straight from ${run.id}`, issueText: await this.taskOf(run) });
    return chat;
  }

  // The owner speaks to the lead of a run. One that never had a lead gets it now.
  async sendToRun(run: RunRecord, text: unknown): Promise<Chat> {
    clean(text);
    const { chat, isNew } = await this.leadOf(run);
    // Waits for the owner's words below, so the lead answers both at once.
    if (isNew) await this.store.add(chat.id, { role: "event", runId: run.id, text: `The lead joins ${run.id}. The run is ${run.status}.`, issueText: await this.taskOf(run) });
    await this.send(chat.id, text);
    return chat;
  }

  async taskOf(run: RunRecord): Promise<string | null> {
    return (await this.issueText(run.id))?.slice(0, ISSUE_TEXT_MAX) ?? null;
  }

  // One feature, one chat: a run goes to the chat that already leads it, else
  // to the one that filed its issue, else to a new one. In a line, so two
  // requests never open two chats for the same run.
  leadOf(run: RunRecord): Promise<{ chat: Chat; isNew: boolean }> {
    const next = this.leading.then(async () => {
      const chats = (await this.store.list()).filter((c) => c.kind === "feature");
      const known = chats.find((c) => c.runId === run.id);
      if (known) return { chat: known, isNew: false };
      const chat = chats.find((c) => !c.runId && c.filed?.issueId === run.id) ?? (await this.store.create({ kind: "feature", title: run.title.replace(/^\[[^\]]*\]\s*/, "") }));
      await this.store.update(chat.id, (c) => {
        c.runId = run.id;
        if (c.filed) c.plan = { ...c.filed, status: "approved" };
        // How it ended is no news to a lead that joins afterwards.
        if (ENDED.has(run.status)) c.reported = attemptKey(run);
      });
      return { chat, isNew: true };
    });
    this.leading = next.catch(() => {});
    return next;
  }

  // approve: file the issue and start. file: only file it. start: start what
  // was filed earlier.
  // planId is the plan the owner had on screen: a plan the lead replaced a
  // moment ago must never start from a tap on the old one.
  // workflowId: the owner picked another workflow than the lead suggested.
  async answerPlan(id: string, planId: unknown, action: unknown, workflowId?: string): Promise<Chat | null> {
    if (action !== "approve" && action !== "file" && action !== "start" && action !== "decline") throw new ChatError(400, "bad_action", "Unknown answer");
    if (this.answering.has(id)) throw new ChatError(409, "busy", "Already working on it");
    this.answering.add(id);
    try {
      const chat = await this.store.get(id);
      if (!chat) throw new ChatError(404, "chat_not_found", "This chat is gone");
      if (!chat.plan || chat.plan.id !== planId) throw new ChatError(409, "plan_changed", "The plan changed. Read the new one first.");
      if (chat.plan.status !== (action === "start" ? "filed" : "waiting")) throw new ChatError(409, "plan_answered", "This plan was already answered");
      if (action === "decline") {
        // Declining a change to a filed plan leaves the filed one standing.
        await this.store.update(id, (c) => void (c.plan = c.filed ?? (c.plan && { ...c.plan, status: "declined" })));
        await this.store.add(id, { role: "note", text: "Plan not approved" });
        return this.store.get(id);
      }
      if (action === "file" && !this.fileIssue) throw new ChatError(503, "no_tracker", "No issue tracker is set up");
      if (action === "file" && chat.plan.issueId) throw new ChatError(409, "already_filed", `This plan already belongs to ${chat.plan.issueId}`);

      let plan: Plan = { ...chat.plan, workflowId: workflowId ?? chat.plan.workflowId ?? null };
      const fileNow = action !== "start" && !plan.issueId && this.fileIssue;
      if (fileNow) plan = await this.file(id, plan);
      if (action === "file") return this.store.get(id);

      const { scope, issueId } = plan;
      // Filed earlier: the owner may have edited the issue since, so the issue
      // is the task. Filed just now: the brief they approved, to the letter.
      const task = action === "start" ? {} : { brief: plan.brief, briefOnly: Boolean(fileNow) };
      // A refusal here ("agents busy") leaves the plan open for another tap.
      const run = await this.startRun({ issueId, title: taggedTitle(plan), scope, workflowId: plan.workflowId, ...task }).catch(async (err: unknown) => {
        if (errorCode(err) !== "issue_not_found" || chat.filed?.issueId !== issueId) throw err;
        await this.forgetIssue(id, plan);
        throw new ChatError(409, "issue_gone", `${issueId} is gone from Linear. You can file this plan again.`);
      });
      await this.store.update(id, (c) => {
        // The lead may have replaced its plan while the run was starting.
        c.plan = { ...plan, status: "approved" };
        c.runId = run.id;
      });
      await this.store.add(id, { role: "run", runId: run.id, text: "Plan approved, agents started" });
      return this.store.get(id);
    } finally {
      this.answering.delete(id);
    }
  }

  // The owner's answer to something the lead wants to do on this computer.
  // actionId is the card they had on screen, for the same reason as planId.
  async answerAction(id: string, actionId: unknown, answer: unknown): Promise<ChatAction> {
    if (answer !== "approve" && answer !== "decline") throw new ChatError(400, "bad_action", "Unknown answer");
    if (this.answering.has(id)) throw new ChatError(409, "busy", "Already working on it");
    this.answering.add(id);
    try {
      const chat = await this.store.get(id);
      if (!chat) throw new ChatError(404, "chat_not_found", "This chat is gone");
      const action = chat.action;
      if (!action || action.id !== actionId) throw new ChatError(409, "action_changed", "The lead asks for something else now. Read that first.");
      if (action.status !== "waiting") throw new ChatError(409, "action_answered", "This was already answered");
      const answered: ChatAction = { ...action, status: answer === "approve" ? "done" : "declined" };
      if (answer === "approve") {
        if (!this.stopRunners) throw new ChatError(503, "no_runners", "Stopping runners is not set up");
        answered.outcome = await this.stopRunners(action.runners.map((r) => r.id));
      }
      await this.store.update(id, (c) => {
        // The lead may have asked for something new while this one ran.
        if (c.action?.id === actionId) c.action = answered;
      });
      await this.store.add(id, { role: "note", text: answer === "approve" ? stopReport(answered) : "Stopping not approved" });
      return answered;
    } finally {
      this.answering.delete(id);
    }
  }

  async file(id: string, plan: Plan): Promise<Plan> {
    if (!this.fileIssue) throw new ChatError(503, "no_tracker", "No issue tracker is set up");
    // Only a plan for a new issue carries these.
    const fields = plan.priority ? { priority: plan.priority, labels: plan.labels, project: plan.project, links: plan.links } : {};
    const issue = await this.fileIssue({ id: plan.fileKey ?? plan.id, title: taggedTitle(plan), description: `${plan.summary}\n\n${plan.brief}`, scope: plan.scope, ...fields });
    // An earlier read back is about an issue that is gone.
    const filed: Plan = { ...plan, status: "filed", issueId: issue.id, issueUrl: issue.url, filedAs: issue.filedAs };
    await this.store.update(id, (c) => {
      c.filed = filed;
      // The lead may have proposed a change meanwhile: it is about this issue.
      if (c.plan?.id === plan.id) c.plan = filed;
      else if (c.plan && !c.plan.issueId) Object.assign(c.plan, { issueId: issue.id, issueUrl: issue.url });
    });
    // The owner asked for these fields: a gap is said, not left to be found.
    const gaps = issue.missing?.length ? `. Not set: ${issue.missing.join(", ")}` : "";
    await this.store.add(id, { role: "note", text: `Filed as ${issue.id}${issue.filedAs ? `: ${issue.filedAs}` : ""}${gaps}` });
    return filed;
  }

  // The filed issue was deleted. The tracker may still hold its old id, so
  // filing again needs a new one.
  forgetIssue(id: string, plan: Plan): Promise<void> {
    return this.store.update(id, (c) => {
      c.filed = null;
      if (!c.plan || c.plan.issueId !== plan.issueId) return;
      Object.assign(c.plan, { status: "waiting", issueId: null, issueUrl: null, filedAs: undefined, fileKey: randomUUID() });
    });
  }

  // Called on a timer with the current runs.
  async tellLeads(runs: RunRecord[]): Promise<void> {
    const byId = new Map(runs.map((r) => [r.id, r]));
    for (const chat of await this.store.list()) {
      const run = chat.runId ? byId.get(chat.runId) : null;
      if (!run || !ENDED.has(run.status) || !this.settled(run)) continue;
      const key = attemptKey(run);
      if (chat.reported === key) continue;
      await this.store.update(chat.id, (c) => void (c.reported = key));
      await this.engine.say(chat.id, {
        role: "event",
        runId: run.id,
        text: `Run ${run.id}, attempt ${run.iteration ?? 1}, ended: ${run.status}${run.outcome ? ` (${run.outcome === "ready" ? "ready" : "needs a human"})` : ""}.`,
        ...(run.error ? { agentText: String(run.error).slice(0, 2000) } : {}),
      });
    }
  }
}

export const OWN_ATTEMPTS_MAX = 2;

// Wraps continueRun for the lead: it may retry twice, then the owner speaks.
export async function countOwnAttempt<T>(store: ChatStore, chatId: string, fn: () => Promise<T>): Promise<T> {
  const chat = await store.get(chatId);
  if (!chat) throw new ToolError("This chat is gone");
  if ((chat.ownAttempts ?? 0) >= OWN_ATTEMPTS_MAX) {
    throw new ToolError("You already started two attempts by yourself. Tell the owner where it stands and wait for their answer.");
  }
  const out = await fn();
  await store.update(chatId, (c) => void (c.ownAttempts = (c.ownAttempts ?? 0) + 1));
  return out;
}
