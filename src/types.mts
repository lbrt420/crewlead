// The shapes more than one module works with: the config, a workflow, a run
// and its parts, a chat, a runner. Types only; the checks that turn parsed
// JSON into these live in lib/guards.mts.

// ---------- config.json ----------

export type CredentialKind = "oauth" | "apiKey";

/** "sandbox.egress": what a sandbox may reach (see docs/egress.md). */
export interface EgressConfig {
  enabled: boolean;
  allow: string[];
  ports: number[];
  credential: CredentialKind;
  image: string;
}

/** Limits one run may not pass (see lib/limits.mts). */
export interface LimitsConfig {
  stepMinutes: number;
  runMinutes: number;
  diskGb: number;
  minFreeGb: number;
  diskCheckSeconds: number;
  cleanupDays: number;
}

export interface SandboxConfig extends LimitsConfig {
  image: string;
  memory: string;
  cpus: number;
  cloneDepth: number;
  install: string[];
  webInstall: string[];
  mounts: { host: string; sandbox: string }[];
  skills?: string[];
  linkedPaths?: string[];
  egress: EgressConfig;
}

export interface ServicesConfig {
  mongo: boolean;
  /** One Mongo for all runs instead of one per run. Needs "mongo". */
  sharedMongo: boolean;
  redis: boolean;
  env: Record<string, string>;
}

/** "issues": how an issue is filed from a chat (see docs/issues.md). */
export interface IssuesConfig {
  // Name of a tracker template: its text ends every issue, and its status,
  // assignee, project and priority are the defaults.
  template: string | null;
  // Name of the status to file in. Left out, the template's or the team's.
  status: string | null;
  assignee: "me" | null;
  cycle: "current" | null;
  // Label groups the lead picks one label from each of, like { "size": [...] }.
  labels: Record<string, string[]>;
}

/**
 * "phone": the agent phone and its app build (see docs/phone.md). The phone's
 * own keys are checked by lib/phone.mts when the config is read. The build
 * keys are checked where they are used (lib/app-build.mts), so they stay
 * unknown here.
 */
export interface PhoneConfig {
  sdk?: string;
  avd?: string;
  avdHome?: string;
  port?: number;
  apiPort?: number;
  package?: string;
  gpu?: string;
  // How long a walkthrough waits in line for the phone, and how long the phone may take to start.
  waitMinutes?: number;
  bootSeconds?: number;
  // After a run the phone stays on for the owner: for how long at most, and
  // how long unused before a waiting run gets it.
  holdHours?: number;
  idleMinutes?: number;
  // Accepts an emulator on this computer's own network. Off unless true.
  unsafeShareHostNetwork?: boolean;
  buildAllow?: string[];
  buildNetwork?: string | null;
  [key: string]: unknown;
}

export interface WebConfig {
  chrome?: string;
  puppeteerFrom?: string;
}

export interface ReviewBot {
  login: string;
  name: string;
}

export interface Config {
  name: string;
  repo: string;
  baseBranch: string;
  issuePrefix: string;
  github: string;
  dataDir: string;
  reviewBot: ReviewBot | null;
  humanOnlyMarker: string | null;
  sensitivePaths: string[];
  sandbox: SandboxConfig;
  services: ServicesConfig;
  issues: IssuesConfig;
  phone: PhoneConfig | null;
  web: WebConfig | null;
  voice: { id?: string } | null;
  leadModel: string;
  publicHost: string | null;
  checker: CheckerConfig;
}

/** "checker": limits of the independent check (see docs/checker.md). */
export interface CheckerConfig {
  // How much diff one check may send to the other provider.
  maxDiffKb: number;
  // For the whole step, the retry included.
  timeoutSeconds: number;
}

/** Dashboard settings in <dataDir>/settings.json. */
export interface Settings {
  autoPr: boolean;
  maxAgents: number;
}

// ---------- models and workflows ----------

export interface Model {
  id: string;
  label: string;
  short: string;
}

export type StepKind = "plan" | "implement" | "review" | "walkthrough" | "report" | "custom" | "check";

export interface WorkflowStep {
  kind: StepKind;
  // A Claude model id. For "check" it is the other provider's own model name.
  model: string;
  instructions: string;
  // Only an own step ("custom") carries its name.
  label?: string;
  // Only "check": the id of the provider whose model reads the change.
  provider?: string;
}

/** A step with the unique key, agent name and label a run knows it by. */
export interface NamedStep extends WorkflowStep {
  key: string;
  agent: string;
  label: string;
}

export interface Workflow {
  id: string;
  name: string;
  fixRounds: number;
  steps: WorkflowStep[];
  // Counts the saves, so a device with an older copy cannot overwrite.
  rev?: number;
}

/** What <dataDir>/workflows.json holds. */
export interface WorkflowFile {
  workflows: Workflow[];
  defaultId?: string;
}

// ---------- a run ----------

// "setup", "pr", or the key of a workflow step ("plan", "review-2", ...).
export type PhaseKey = string;

export type PhaseStatus = "pending" | "running" | "done" | "failed" | "skipped";
export type RunStatus = "queued" | "running" | "done" | "failed" | "blocked" | "stopped";
export type RunOutcome = "ready" | "needs_human" | null;

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
}

export interface Phase {
  key: PhaseKey;
  label: string;
  status: PhaseStatus;
  // Short model name ("sonnet", "opus", ...) as shown on the dashboard.
  model: string | null;
  agent: string | null;
  // Fix round this phase last ran in (1 = first pass).
  round: number;
  startedAt: string | null;
  finishedAt: string | null;
  summary: string | null;
  tokens: Tokens | null;
}

/** A phase as a run file holds it: files of older versions lack the later fields. */
export type StoredPhase = Pick<Phase, "key" | "label" | "status"> & Partial<Omit<Phase, "key" | "label" | "status">>;

export interface Check {
  step: string;
  result: "pass" | "fail" | "human";
  evidence: string;
}

/** What one walkthrough found. */
export interface WalkResult {
  pass: boolean;
  checks: Check[];
  issues: string[];
}

export interface WalkRound extends WalkResult {
  round: number;
  // The attempt it belongs to; rounds of earlier attempts stay on the run.
  iteration?: number;
}

export interface Feedback {
  at: string;
  text: string;
  // The attempt this request started.
  iteration: number;
}

export interface Attempt {
  iteration: number;
  status: RunStatus;
  outcome: RunOutcome;
  finishedAt: string | null;
  prUrl: string | null;
}

export interface Commit {
  sha: string;
  subject: string;
}

export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

/** What no step has settled yet, over all attempts: see runFlow. */
export interface OpenWork {
  unreviewed: boolean;
  attention: string[];
}

/** "Fix review comments" attempts push and merge by themselves. */
export interface Ship {
  pr: number;
  prUrl: string;
  threadIds?: string[];
}

/** The merge watcher's progress, written by the dashboard server. */
export interface MergeState {
  status: string;
  reason?: string | null;
  at: string;
  sha?: string;
}

/** A changed file the push guard held back, and why in a few words. */
export interface FlaggedFile {
  path: string;
  reason: string | null;
}

export interface PrProblem {
  code: string;
  message: string;
  // Only with "sensitive_paths", and not on runs from before the list was kept.
  files?: FlaggedFile[];
  // How many were flagged in all: `files` stops at a limit.
  filesTotal?: number;
  // Why the independent check holds the push, when it does. For the owner only.
  check?: string;
}

// ---------- the independent check ----------

export type CheckSeverity = "high" | "medium" | "low";
export type CheckKind = "malicious" | "removed" | "out_of_scope" | "incomplete" | "other";
// "failed": the check itself did not finish (no key, provider error, timeout, unreadable answer).
export type CheckStatus = "clean" | "concerns" | "unsure" | "failed";

export interface CheckFinding {
  severity: CheckSeverity;
  kind: CheckKind;
  // Always one of the run's changed files, or null.
  file: string | null;
  line: number | null;
  what: string;
  why: string;
}

/**
 * What another provider's model said about one commit. Written by the run for
 * the owner. It never goes into an agent prompt, the sandbox or a lead tool.
 */
export interface CheckResult {
  provider: string;
  providerName: string;
  model: string;
  // The commit it read. A result counts for this commit only.
  sha: string | null;
  status: CheckStatus;
  // False when part of the change was not sent: then even "clean" holds the push.
  complete: boolean;
  // Why it did not finish, with status "failed".
  error: string | null;
  summary: string | null;
  findings: CheckFinding[];
  // What the model was not shown, in plain lines.
  leftOut: string[];
  tokens: { input: number; output: number } | null;
  ms: number;
  at: string;
}

/**
 * A run as its file holds it. The launcher writes a shorter record than the
 * run process later does, and files of older versions lack newer fields, so
 * only what every version wrote is required.
 */
export interface RunRecord {
  id: string;
  title: string;
  status: RunStatus;
  startedAt: string;
  scope?: string;
  branch?: string;
  base?: string;
  // The commit the work is measured against, recorded by the host when it
  // made the run's clone. Host checks use this, never the ref name above.
  baseSha?: string | null;
  // The commit the branch was on at the run's last fetch out of the sandbox.
  // The steps checked that one, so only that one is pushed from the dashboard.
  headSha?: string | null;
  // "ready": walkthrough passed. "needs_human": still failing after the last
  // fix round, or nothing it could check. Null while running.
  outcome?: RunOutcome;
  finishedAt?: string | null;
  round?: number;
  maxRounds?: number;
  plan?: string | null;
  // Keys of the steps this attempt leaves out, picked by the lead.
  skip?: string[];
  open?: OpenWork;
  // The run's own copy: editing a workflow never changes a run that uses it.
  // Runs from before workflows have none.
  workflow?: Workflow;
  rounds?: WalkRound[];
  phases?: StoredPhase[];
  commits?: Commit[];
  files?: FileChange[];
  prUrl?: string | null;
  // Why auto PR did not push: a stable code the dashboard can act on
  // ("sensitive_paths" shows "Push anyway"), plus the message.
  prError?: PrProblem | null;
  // The independent check of this attempt, when its workflow has that step.
  check?: CheckResult | null;
  // A result that held the push and was not acted on by the owner. A later
  // attempt on the same commit keeps it: asking again must not clear a hold.
  heldCheck?: CheckResult | null;
  // Dashboard path of the report page the reporter agent wrote.
  artifactUrl?: string | null;
  // The walkthrough video with voice over, next to the report.
  videoUrl?: string | null;
  webVideoUrl?: string | null;
  error?: string | null;
  ship?: Ship | null;
  merge?: MergeState | null;
  /** Set by the dashboard, never stored: this run keeps its phone on for the owner. */
  phoneHold?: { since: string; until: string } | null;
  /** Set by the dashboard, never stored: "Open the phone" would work for this run. */
  canOpenPhone?: boolean;
  // Set while the walkthrough waits in line for the agent phone: who has it,
  // how many runs are ahead, and since when this one waits.
  phoneWait?: { holder: string; ahead: number; since: string } | null;
  // 1 for the first attempt; each change request from the owner adds one.
  iteration?: number;
  feedback?: Feedback[];
  history?: Attempt[];
  // Lets the dashboard tell a live run from one killed by OOM or a reboot,
  // which skip every exit handler.
  pid?: number;
}

/** A run inside its own process, where every field is set. */
export interface Run extends RunRecord {
  scope: string;
  branch: string;
  base: string;
  outcome: RunOutcome;
  finishedAt: string | null;
  round: number;
  maxRounds: number;
  plan: string | null;
  workflow: Workflow;
  rounds: WalkRound[];
  phases: Phase[];
  commits: Commit[];
  files: FileChange[];
  prUrl: string | null;
  prError: PrProblem | null;
  check: CheckResult | null;
  heldCheck: CheckResult | null;
  artifactUrl: string | null;
  error: string | null;
  iteration: number;
  feedback: Feedback[];
  history: Attempt[];
  pid: number;
}

// ---------- runners ----------

export type RunnerGuard = "portal" | "agents" | null;
export type StopOutcome = "stopped" | "gone" | "still_running" | "portal" | "agents";

/** One program the owner started on this computer, as the Runners page shows it. */
export interface Runner {
  id: string;
  // Why a chat may not stop it. The demo's sample runners have none.
  guard?: RunnerGuard;
  kind: string;
  label: string;
  detail: string;
  folder?: string;
  inside?: string;
  branch?: string | null;
  startedAt: string;
  ports: number[];
}

/** The one agent phone, as the Runners page shows it. */
export interface PhoneStatus {
  avd: string;
  // False: the emulator shares this computer's network ("phone.unsafeShareHostNetwork").
  isolated: boolean;
  // False: a run that asks for the phone is refused, for the reasons in `problems`.
  ready: boolean;
  problems: string[];
  holder: { runId: string; since: string } | null;
  // Next first.
  waiting: { runId: string; since: string }[];
}

export interface RunnerList {
  supported: boolean;
  runners: Runner[];
  // Null or left out: this crewlead has no phone.
  phone?: PhoneStatus | null;
}

// ---------- chats ----------

export type ChatKind = "feature" | "general";
export type Scope = "backend" | "web" | "app" | "full stack";

export interface Plan {
  id: string;
  title: string;
  scope: Scope;
  summary: string;
  brief: string;
  issueId: string | null;
  issueUrl?: string | null;
  workflowId: string | null;
  status: "waiting" | "filed" | "approved" | "declined";
  // Our id for the tracker, so filing twice never makes two issues.
  fileKey?: string;
  // How the issue is filed. Absent on a plan for an issue that exists.
  priority?: "urgent" | "high" | "medium" | "low";
  labels?: string[];
  project?: string | null;
  links?: IssueLinks;
  // What the tracker held when the issue was read back after filing.
  filedAs?: string;
}

/** Other issues a new one is tied to, by id. */
export interface IssueLinks {
  related: string[];
  // These must land first.
  blockedBy: string[];
  // These wait for the new issue.
  blocks: string[];
}

/** What the lead can pick from when it files an issue. */
export interface TrackerFields {
  priorities: readonly string[];
  labels: Record<string, string[]>;
  projects: { name: string; state: string | null }[];
  // What the owner's settings put on every issue.
  status: string | null;
  assignee: string | null;
  cycle: string | null;
  // The project an issue gets when the lead names none.
  project: string | null;
}

/** Something the lead wants done on this computer, waiting for the owner's OK. */
export interface ChatAction {
  id: string;
  type: "stop_runners";
  runners: Runner[];
  status: "waiting" | "done" | "declined";
  outcome?: Record<string, StopOutcome>;
}

export interface Chat {
  id: string;
  kind: ChatKind;
  title: string;
  sessionId: string;
  // True once Claude has stored the session, so later turns resume it.
  started: boolean;
  // Messages handed to a turn, and messages a turn really answered. A turn
  // that failed leaves a gap, and the next one gets those words again.
  delivered: number;
  answered: number;
  inFlight: boolean;
  plan: Plan | null;
  runId: string | null;
  // The last finished attempt the lead was told about.
  reported: string | null;
  createdAt: string;
  updatedAt: string;
  leadAt?: string;
  filed?: Plan | null;
  action?: ChatAction;
  // Attempts the lead started by itself since the owner last spoke.
  ownAttempts?: number;
  spokeAt?: string;
  leadStopped?: string;
}

export type ChatRole = "you" | "lead" | "event" | "note" | "run" | "error" | "plan" | "action" | "link";

/** A message before the store stamps it. */
export interface NewChatMessage {
  role: ChatRole;
  text: string;
  runId?: string;
  issueText?: string | null;
  agentText?: string;
  planId?: string;
  actionId?: string;
  chatId?: string;
  runners?: Runner[];
}

export interface ChatMessage extends NewChatMessage {
  // Null only for a line that was damaged on disk.
  at: string | null;
}

/** An issue of the tracker, as the picker lists it. */
export interface IssueSummary {
  id: string;
  title: string;
  url: string | null;
  status: string | null;
  priority: string | null;
  labels: string[];
  updatedAt: string | null;
}
