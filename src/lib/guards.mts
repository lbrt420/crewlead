// Checks for data that comes from outside this process: JSON read from disk,
// request bodies, the output of git, docker and gh, anything an agent or
// Claude printed. Each returns the value typed, or says it is not that.

import type {
  Attempt, Chat, ChatAction, ChatMessage, Check, CheckFinding, CheckResult, Commit, Feedback, FileChange, FlaggedFile, IssueSummary, MergeState, OpenWork, Plan, PrProblem, Runner, RunRecord,
  Ship, StoredPhase, Tokens, WalkRound, Workflow, WorkflowFile, WorkflowStep,
} from "../types.mts";

type Is<T> = (v: unknown) => v is T;

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isString = (v: unknown): v is string => typeof v === "string";
export const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
export const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

const listOf = <T,>(is: Is<T>): Is<T[]> => (v): v is T[] => Array.isArray(v) && v.every(is);
const oneOf = <const T extends string>(words: readonly T[]): Is<T> => (v): v is T => typeof v === "string" && (words as readonly string[]).includes(v);
/** A field that may be left out. */
const opt = <T,>(v: unknown, is: Is<T>): v is T | undefined => v === undefined || is(v);
const orNull = <T,>(v: unknown, is: Is<T>): v is T | null => v === null || is(v);
/** A field that may be left out or null. */
const optNull = <T,>(v: unknown, is: Is<T>): v is T | null | undefined => v == null || is(v);

/** Walks into nested objects; undefined as soon as a step is not an object. */
export function dig(value: unknown, ...keys: string[]): unknown {
  let at = value;
  for (const key of keys) {
    if (!isRecord(at)) return undefined;
    at = at[key];
  }
  return at;
}

export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// ---------- errors ----------

/** The `code` of a Node or child process error, when it has one. */
export const errorCode = (err: unknown): unknown => (isRecord(err) ? err.code : undefined);

/** The message of whatever was thrown. */
export const errorText = (err: unknown): string => String(isRecord(err) && err.message != null ? err.message : err);

/** What a failed child process said: its stderr, else the error's own message. */
export const failureText = (err: unknown): string => String((isRecord(err) && (err.stderr || err.message)) || err);

// ---------- workflows ----------

export const STEP_KINDS = ["plan", "implement", "review", "walkthrough", "report", "custom", "check"] as const;
const isStepKind = oneOf(STEP_KINDS);

const isWorkflowStep = (v: unknown): v is WorkflowStep => isRecord(v) && isStepKind(v.kind) && isString(v.model) && isString(v.instructions) && opt(v.label, isString) && opt(v.provider, isString);

export const isWorkflow = (v: unknown): v is Workflow =>
  isRecord(v) && isString(v.id) && isString(v.name) && isNumber(v.fixRounds) && listOf(isWorkflowStep)(v.steps) && opt(v.rev, isNumber);

export const isWorkflowFile = (v: unknown): v is WorkflowFile => isRecord(v) && listOf(isWorkflow)(v.workflows) && v.workflows.length > 0 && opt(v.defaultId, isString);

// ---------- runs ----------

export const RUN_STATUSES = ["queued", "running", "done", "failed", "blocked", "stopped"] as const;
const isRunStatus = oneOf(RUN_STATUSES);
const isPhaseStatus = oneOf(["pending", "running", "done", "failed", "skipped"]);
const isOutcome = oneOf(["ready", "needs_human"]);

const isTokens = (v: unknown): v is Tokens => isRecord(v) && isNumber(v.input) && isNumber(v.output) && isNumber(v.cacheRead);

const isStoredPhase = (v: unknown): v is StoredPhase =>
  isRecord(v) &&
  isString(v.key) &&
  isString(v.label) &&
  isPhaseStatus(v.status) &&
  optNull(v.model, isString) &&
  optNull(v.agent, isString) &&
  opt(v.round, isNumber) &&
  optNull(v.startedAt, isString) &&
  optNull(v.finishedAt, isString) &&
  optNull(v.summary, isString) &&
  optNull(v.tokens, isTokens);

const isCheck = (v: unknown): v is Check => isRecord(v) && isString(v.step) && oneOf(["pass", "fail", "human"])(v.result) && isString(v.evidence);

const isWalkRound = (v: unknown): v is WalkRound =>
  isRecord(v) && isNumber(v.round) && opt(v.iteration, isNumber) && isBoolean(v.pass) && listOf(isCheck)(v.checks) && isStringList(v.issues);

const isCommit = (v: unknown): v is Commit => isRecord(v) && isString(v.sha) && isString(v.subject);
const isFileChange = (v: unknown): v is FileChange => isRecord(v) && isString(v.path) && isNumber(v.added) && isNumber(v.removed);
const isFeedback = (v: unknown): v is Feedback => isRecord(v) && isString(v.at) && isString(v.text) && isNumber(v.iteration);

const isAttempt = (v: unknown): v is Attempt =>
  isRecord(v) && isNumber(v.iteration) && isRunStatus(v.status) && optNull(v.outcome, isOutcome) && optNull(v.finishedAt, isString) && optNull(v.prUrl, isString);

const isOpenWork = (v: unknown): v is OpenWork => isRecord(v) && isBoolean(v.unreviewed) && isStringList(v.attention);
const isShip = (v: unknown): v is Ship => isRecord(v) && isNumber(v.pr) && isString(v.prUrl) && opt(v.threadIds, isStringList);
const isMergeState = (v: unknown): v is MergeState => isRecord(v) && isString(v.status) && optNull(v.reason, isString) && isString(v.at) && opt(v.sha, isString);
const isFlaggedFile = (v: unknown): v is FlaggedFile => isRecord(v) && isString(v.path) && optNull(v.reason, isString);
// Exported for its test: run files from before the file list have neither of the last two.
export const isPrProblem = (v: unknown): v is PrProblem =>
  isRecord(v) && isString(v.code) && isString(v.message) && opt(v.files, listOf(isFlaggedFile)) && opt(v.filesTotal, isNumber) && opt(v.check, isString);

export const CHECK_SEVERITIES = ["high", "medium", "low"] as const;
export const CHECK_KINDS = ["malicious", "removed", "out_of_scope", "incomplete", "other"] as const;
export const CHECK_VERDICTS = ["clean", "concerns", "unsure"] as const;

const isCheckFinding = (v: unknown): v is CheckFinding =>
  isRecord(v) && oneOf(CHECK_SEVERITIES)(v.severity) && oneOf(CHECK_KINDS)(v.kind) && orNull(v.file, isString) && orNull(v.line, isNumber) && isString(v.what) && isString(v.why);

export const isCheckResult = (v: unknown): v is CheckResult =>
  isRecord(v) &&
  isString(v.provider) &&
  isString(v.providerName) &&
  isString(v.model) &&
  orNull(v.sha, isString) &&
  oneOf([...CHECK_VERDICTS, "failed"])(v.status) &&
  isBoolean(v.complete) &&
  orNull(v.error, isString) &&
  orNull(v.summary, isString) &&
  listOf(isCheckFinding)(v.findings) &&
  isStringList(v.leftOut) &&
  orNull(v.tokens, (t): t is { input: number; output: number } => isRecord(t) && isNumber(t.input) && isNumber(t.output)) &&
  isNumber(v.ms) &&
  isString(v.at);

/**
 * A run file's content. The run process writes these, but a file can be torn,
 * old or edited by hand, and its text fields quote what agents wrote: every
 * field the host later acts on is checked here, once.
 */
export const isRunRecord = (v: unknown): v is RunRecord =>
  isRecord(v) &&
  isString(v.id) &&
  isString(v.title) &&
  isRunStatus(v.status) &&
  isString(v.startedAt) &&
  opt(v.scope, isString) &&
  opt(v.branch, isString) &&
  opt(v.base, isString) &&
  optNull(v.baseSha, isString) &&
  optNull(v.headSha, isString) &&
  optNull(v.outcome, isOutcome) &&
  optNull(v.finishedAt, isString) &&
  opt(v.round, isNumber) &&
  opt(v.maxRounds, isNumber) &&
  optNull(v.plan, isString) &&
  opt(v.skip, isStringList) &&
  opt(v.open, isOpenWork) &&
  opt(v.workflow, isWorkflow) &&
  opt(v.rounds, listOf(isWalkRound)) &&
  opt(v.phases, listOf(isStoredPhase)) &&
  opt(v.commits, listOf(isCommit)) &&
  opt(v.files, listOf(isFileChange)) &&
  optNull(v.prUrl, isString) &&
  optNull(v.prError, isPrProblem) &&
  optNull(v.check, isCheckResult) &&
  optNull(v.heldCheck, isCheckResult) &&
  optNull(v.artifactUrl, isString) &&
  optNull(v.videoUrl, isString) &&
  optNull(v.webVideoUrl, isString) &&
  optNull(v.error, isString) &&
  optNull(v.ship, isShip) &&
  optNull(v.merge, isMergeState) &&
  opt(v.iteration, isNumber) &&
  opt(v.feedback, listOf(isFeedback)) &&
  opt(v.history, listOf(isAttempt)) &&
  opt(v.pid, isNumber);

/** Parses the text of a run file. Null when it is torn or not a run. */
export function parseRunRecord(text: string): RunRecord | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRunRecord(value) ? value : null;
  } catch {
    return null;
  }
}

// ---------- runners ----------

export const isRunner = (v: unknown): v is Runner =>
  isRecord(v) &&
  isString(v.id) &&
  optNull(v.guard, oneOf(["portal", "agents"])) &&
  isString(v.kind) &&
  isString(v.label) &&
  isString(v.detail) &&
  opt(v.folder, isString) &&
  opt(v.inside, isString) &&
  optNull(v.branch, isString) &&
  isString(v.startedAt) &&
  listOf(isNumber)(v.ports);

// ---------- chats ----------

export const SCOPES = ["backend", "web", "app", "full stack"] as const;
export const isScope = oneOf(SCOPES);

const isPlan = (v: unknown): v is Plan =>
  isRecord(v) &&
  isString(v.id) &&
  isString(v.title) &&
  isScope(v.scope) &&
  isString(v.summary) &&
  isString(v.brief) &&
  orNull(v.issueId, isString) &&
  optNull(v.issueUrl, isString) &&
  orNull(v.workflowId, isString) &&
  oneOf(["waiting", "filed", "approved", "declined"])(v.status) &&
  opt(v.fileKey, isString);

const isStopOutcomes = (v: unknown): v is ChatAction["outcome"] =>
  v === undefined || (isRecord(v) && Object.values(v).every(oneOf(["stopped", "gone", "still_running", "portal", "agents"])));

const isChatAction = (v: unknown): v is ChatAction =>
  isRecord(v) && isString(v.id) && v.type === "stop_runners" && listOf(isRunner)(v.runners) && oneOf(["waiting", "done", "declined"])(v.status) && isStopOutcomes(v.outcome);

export const isChat = (v: unknown): v is Chat =>
  isRecord(v) &&
  isString(v.id) &&
  oneOf(["feature", "general"])(v.kind) &&
  isString(v.title) &&
  isString(v.sessionId) &&
  isBoolean(v.started) &&
  isNumber(v.delivered) &&
  isNumber(v.answered) &&
  isBoolean(v.inFlight) &&
  orNull(v.plan, isPlan) &&
  orNull(v.runId, isString) &&
  orNull(v.reported, isString) &&
  isString(v.createdAt) &&
  isString(v.updatedAt) &&
  opt(v.leadAt, isString) &&
  optNull(v.filed, isPlan) &&
  opt(v.action, isChatAction) &&
  opt(v.ownAttempts, isNumber) &&
  opt(v.spokeAt, isString) &&
  opt(v.leadStopped, isString);

const CHAT_ROLES = ["you", "lead", "event", "note", "run", "error", "plan", "action", "link"] as const;

export const isChatMessage = (v: unknown): v is ChatMessage =>
  isRecord(v) &&
  orNull(v.at, isString) &&
  oneOf(CHAT_ROLES)(v.role) &&
  isString(v.text) &&
  opt(v.runId, isString) &&
  optNull(v.issueText, isString) &&
  opt(v.agentText, isString) &&
  opt(v.planId, isString) &&
  opt(v.actionId, isString) &&
  opt(v.chatId, isString) &&
  opt(v.runners, listOf(isRunner));

// ---------- tracker ----------

export const isIssueSummary = (v: unknown): v is IssueSummary =>
  isRecord(v) && isString(v.id) && isString(v.title) && orNull(v.url, isString) && orNull(v.status, isString) && orNull(v.priority, isString) && isStringList(v.labels) && orNull(v.updatedAt, isString);
