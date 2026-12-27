// Pushes an agent branch and opens its PR against the base branch. Runs on the host
// only: the sandbox never holds GitHub credentials. Used by the dashboard's
// "Push and open PR" button and by auto PR mode at the end of a run.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { branchRe, config } from "./config.mts";
import { CHECK_HELD_MESSAGE, checkHold, checkIsStale } from "./checker/hold.mts";
import { failureText } from "./lib/guards.mts";
import { gitReason, isSha, safeGit } from "./lib/safe-git.mts";
import type { FlaggedFile, PrProblem, RunRecord } from "./types.mts";

const exec = promisify(execFile);
const BASE = config.baseBranch;

// A run file and every poll carry the list, so it has an end.
export const FLAGGED_MAX = 50;

export class PrError extends Error {
  status: number;
  code: string;
  /** Only on "sensitive_paths": the files held back, at most FLAGGED_MAX of them. */
  files?: FlaggedFile[];
  filesTotal?: number;
  /** Why the independent check holds the push, when it does. */
  check?: string;
  constructor(status: number, code: string, message: string, files?: FlaggedFile[], check?: string) {
    super(message);
    this.status = status;
    this.code = code;
    if (files) {
      this.files = files.slice(0, FLAGGED_MAX);
      this.filesTotal = files.length;
    }
    if (check) this.check = check;
  }

  /** What a run file and the dashboard keep of it. */
  problem(): PrProblem {
    return { code: this.code, message: this.message, ...(this.files ? { files: this.files, filesTotal: this.filesTotal } : {}), ...(this.check ? { check: this.check } : {}) };
  }
}

// Issue titles start with the scope tag ("[BACKEND] ..."); the PR template
// wants "[AREA][TYPE] title".
export function prTitle(run: RunRecord): string {
  const tag = run.title.match(/^\[([^\]]+)\]\s*/);
  const area = (tag?.[1] ?? "BACKEND").toUpperCase().replace(/[\s_]+/g, " ");
  const bare = tag ? run.title.slice(tag[0].length) : run.title;
  // Agent commits mix types (test, fix, review fixes); the strongest wins.
  const types = (run.commits ?? []).map((c) => c.subject.match(/^(\w+)\(/)?.[1]);
  const type = ["feat", "fix", "perf", "refactor"].find((t) => types.includes(t)) ?? "chore";
  return `[${area}][${type.toUpperCase()}] ${bare} (${run.id})`;
}

function walkthroughNotes(run: RunRecord): string {
  const rounds = run.rounds ?? [];
  if (!(run.phases ?? []).some((p) => p.key === "walkthrough")) return "- Not tried on the running app: the workflow had no walkthrough step.";
  const last = rounds.at(-1);
  if (!last) return "- No walkthrough result.";
  const old = (last.iteration ?? 1) !== (run.iteration ?? 1) ? "\n- That was an earlier attempt. The latest one was not tried on the running app." : "";
  const mark = { pass: "[x]", fail: "[ ] FAILED:", human: "[ ] needs a human:" };
  const fixes = rounds.length > 1 ? `\n- Fix rounds: ${rounds.length - 1}` : "";
  return `- Walkthrough (round ${last.round}, real requests against the branch):${fixes}${old}\n${last.checks
    .map((c) => `  - ${mark[c.result] ?? "[ ]"} ${c.step}`)
    .join("\n")}`;
}

export function prBody(run: RunRecord): string {
  const phase = (key: string) => (run.phases ?? []).find((p) => p.key === key);
  const writer = phase("implement")?.model ?? "unknown";
  const review = phase("review");
  const reviewed = run.open?.unreviewed ? "the latest changes were not reviewed" : review ? `reviewed by ${review.model ?? "unknown"}, both autonomous` : "not reviewed, the workflow had no review step";
  const notes = [phase("implement"), review]
    .flatMap((p) => (p?.summary ? [`**${p.label} (${p.model}):**\n${p.summary}`] : []))
    .join("\n\n");
  return `## What
${(run.commits ?? []).map((c) => `- ${c.subject} (${c.sha.slice(0, 9)})`).join("\n")}

## Why
- Issue ${run.id}: ${run.title}

## Scope
- Area: ${(run.title.match(/^\[([^\]]+)\]/)?.[1] ?? "backend").toLowerCase()}
- Type: see title
- Breaking changes: not assessed by the agents, check in review

## Screenshots / Video (UI changes)
- See the run report on the dashboard. Written by autonomous agents: any UI change still needs your own look.

## Testing
- [ ] Local run succeeds
- [ ] Happy path verified
- [ ] Edge case(s) verified
- [ ] No regressions observed

Notes:
- The agents ran the affected tests inside the sandbox.
${walkthroughNotes(run)}

${notes}

## Risks
- Code written by ${writer} and ${reviewed}. Needs a human review before merge.

## Rollback Plan
- Revert this PR.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`;
}

// Paths that run with secrets or change how builds, tools and agents behave.
// Pushing them triggers CI with repo secrets, and merging them changes what
// runs on the owner's computer, before any human has read the diff. They
// never go out automatically and need an explicit "push anyway".
// Only the automatic push is held back: the owner can always push by hand.
const BUILT_IN_SENSITIVE: [reason: string, patterns: RegExp[]][] = [
  // Each of these runs on a push, with that host's secrets
  ["CI", [
    /^\.github\//,
    /(^|\/)codemagic\.ya?ml$/,
    /(^|\/)\.gitlab-ci\.ya?ml$/,
    /(^|\/)\.circleci\//,
    /(^|\/)\.buildkite\//,
    /(^|\/)Jenkinsfile(\.[^/]*)?$/,
    /(^|\/)(azure|bitbucket)-pipelines\.ya?ml$/,
  ]],
  ["agent instructions", [/(^|\/)(CLAUDE|AGENTS)\.md$/]],
  ["agent settings", [/^\.sandcastle\//, /(^|\/)\.claude\//, /(^|\/)\.mcp\.json$/]],
  ["git hooks", [/(^|\/)\.husky\//]],
  ["editor settings", [/(^|\/)\.vscode\//]],
  ["git settings", [/(^|\/)\.git(attributes|modules)$/]],
  ["environment file", [/(^|\/)\.env(\.[^/]*)?$/]],
  ["container", [/(^|\/)Dockerfile[^/]*$/, /(^|\/)[^/]*\.dockerfile$/i, /^docker\//, /(^|\/)(docker-)?compose(\.[^/]*)?\.ya?ml$/]],
  ["lockfile", [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/, /(^|\/)pubspec\.lock$/, /(^|\/)(Podfile|Gemfile)\.lock$/]],
  ["packages", [
    /(^|\/)package\.json$/,
    /(^|\/)pnpm-workspace\.yaml$/,
    /(^|\/)\.(npmrc|yarnrc|yarnrc\.yml|pnpmfile\.cjs)$/,
    /(^|\/)pubspec\.yaml$/,
    // The Ruby tools of a release lane
    /(^|\/)(Podfile|Gemfile)$/,
  ]],
  // Gradle and its wrapper (a script plus a jar that every build runs),
  // wherever a project keeps them
  ["phone build", [
    /(^|\/)android\/.*\.(gradle|kts|properties)$/,
    /(^|\/)ios\/.*\.xcconfig$/,
    /\.gradle(\.kts)?$/,
    /(^|\/)gradlew(\.bat)?$/,
    /(^|\/)gradle\/wrapper\//,
    /(^|\/)fastlane\//,
    /\.(xcodeproj|xcworkspace)\//,
  ]],
  // Scripts and tool config that run at build, test or install time
  ["script", [/\.(sh|bash|zsh|ps1|bat|cmd)$/i]],
  ["build config", [/(^|\/)[^/]*\.config\.(js|ts|mjs|cjs|mts|cts)$/, /(^|\/)Makefile$/]],
];

const SENSITIVE: [reason: string, patterns: RegExp[]][] = [["your own rule", config.sensitivePaths.map((p) => new RegExp(p))], ...BUILT_IN_SENSITIVE];

/** Why a path is held back, in two or three words for the dashboard; null when it is not. */
export const sensitiveReason = (file: string): string | null => SENSITIVE.find(([, patterns]) => patterns.some((re) => re.test(file)))?.[0] ?? null;

export const isSensitivePath = (file: string): boolean => sensitiveReason(file) !== null;

const LINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

export interface RawDiffEntry {
  status: string;
  oldMode: string;
  newMode: string;
  paths: string[];
  // Of a rename or copy: how alike the two files are, in percent.
  score?: number;
}

/**
 * Reads `git diff --raw -z`. A rename or copy, should git report one, comes
 * back with both of its paths.
 */
export function parseRawDiff(raw: string): RawDiffEntry[] {
  const fields = raw.split("\0");
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])(\d*)$/.exec(fields[i]);
    if (!meta) {
      if (fields[i]) throw new Error(`unexpected diff output: ${fields[i].slice(0, 80)}`);
      continue;
    }
    const count = meta[3] === "R" || meta[3] === "C" ? 2 : 1;
    const paths = fields.slice(i + 1, i + 1 + count);
    if (paths.length !== count || paths.some((p) => !p)) throw new Error("diff output ended inside an entry");
    entries.push({ status: meta[3], oldMode: meta[1], newMode: meta[2], paths, ...(meta[4] ? { score: Number(meta[4]) } : {}) });
    i += count;
  }
  return entries;
}

// `note`: the reason belongs in the sentence too, a path alone would not say it.
function flagged(entries: RawDiffEntry[]): { path: string; reason: string; note: boolean }[] {
  const found: { path: string; reason: string; note: boolean }[] = [];
  for (const e of entries) {
    for (const file of e.paths) {
      const reason = sensitiveReason(file);
      if (reason) found.push({ path: file, reason, note: false });
    }
    // A link can point a build or a later agent at any file on the machine
    // that checks the branch out; a submodule pulls in code nobody reviewed.
    const last = e.paths[e.paths.length - 1];
    // Also a link that was one before: only where it points has changed.
    if (e.newMode === LINK_MODE) found.push({ path: last, reason: e.oldMode === LINK_MODE ? "symlink with a new target" : "new symlink", note: true });
    if (e.newMode === SUBMODULE_MODE) found.push({ path: last, reason: "submodule", note: true });
  }
  return found;
}

/** The changed paths the owner must read before they are pushed. */
export function riskyChanges(entries: RawDiffEntry[]): string[] {
  return [...new Set(flagged(entries).map((f) => (f.note ? `${f.path} (${f.reason})` : f.path)))];
}

/** The same paths as data, one entry per path, for the dashboard to list. */
export function riskyFiles(entries: RawDiffEntry[]): FlaggedFile[] {
  const reasons = new Map<string, Set<string>>();
  for (const f of flagged(entries)) reasons.set(f.path, (reasons.get(f.path) ?? new Set()).add(f.reason));
  return [...reasons].map(([path, why]) => ({ path, reason: [...why].join(", ") }));
}

// The commit the branch is compared against. It is the one the host recorded
// when it made the run's clone, and it must still be part of the base branch
// as the remote has it right now. A ref name alone is never trusted.
async function verifiedBase(repoRoot: string, run: RunRecord): Promise<string> {
  const tipRef = `refs/remotes/origin/${BASE}`;
  try {
    await safeGit(repoRoot, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", `+refs/heads/${BASE}:${tipRef}`]);
  } catch (err) {
    throw new PrError(502, "base_unverified", `Could not fetch ${BASE} from origin, so the changed files could not be checked and nothing was pushed: ${gitReason(err)}`);
  }
  const tip = await safeGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${tipRef}^{commit}`]).catch(() => "");
  if (!isSha(tip)) throw new PrError(502, "base_unverified", `origin/${BASE} is not a commit after fetching it. Nothing was pushed.`);
  // Runs from before clones have no recorded commit: the tip just fetched stands in.
  if (run.baseSha == null) return tip;
  if (!isSha(run.baseSha)) throw new PrError(409, "base_unverified", "The base commit recorded for this run is not a commit id. Nothing was pushed.");
  const inBase = await safeGit(repoRoot, ["merge-base", "--is-ancestor", run.baseSha, tip]).then(() => true, () => false);
  if (!inBase) {
    throw new PrError(409, "base_unverified", `The commit this run started from (${run.baseSha.slice(0, 9)}) is not part of origin/${BASE}. Nothing was pushed: check the branch by hand.`);
  }
  return run.baseSha;
}

/** The `git diff` arguments of the guard, from the checked base to one commit id. */
export function guardDiffArgs(base: string, tip: string): string[] {
  return [
    "diff", "--raw", "-z", "--no-abbrev",
    // A moved file shows as its old path removed and its new path added, so
    // both are checked.
    "--no-renames", "--no-ext-diff", "--no-textconv",
    // `diff.ignoreSubmodules` in a config must not hide a submodule that moved.
    "--ignore-submodules=none",
    `${base}...${tip}`,
  ];
}

async function sensitivePaths(repoRoot: string, run: RunRecord, tip: string): Promise<{ names: string[]; files: FlaggedFile[] }> {
  const base = await verifiedBase(repoRoot, run);
  try {
    const entries = parseRawDiff(await safeGit(repoRoot, guardDiffArgs(base, tip)));
    return { names: riskyChanges(entries), files: riskyFiles(entries) };
  } catch (err) {
    throw new PrError(409, "base_unverified", `Could not list what ${run.branch} changes, so nothing was pushed: ${gitReason(err)}`);
  }
}

/**
 * The one commit this push is about. The branch name is read exactly once:
 * the check and the push then both use this id, so a branch that moves in
 * between changes nothing about what goes out.
 */
async function pinnedTip(repoRoot: string, run: RunRecord): Promise<string> {
  const tip = await safeGit(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}^{commit}`]).catch(() => "");
  if (!isSha(tip)) throw new PrError(404, "branch_missing", `Branch ${run.branch} no longer exists`);
  // The commit the run ended on is what its steps reviewed and its report shows.
  if (run.headSha != null && run.headSha !== tip) {
    throw new PrError(409, "branch_moved", `Branch ${run.branch} is at ${tip.slice(0, 9)}, but the run ended at ${String(run.headSha).slice(0, 9)}. Nothing was pushed: check the branch and push it by hand.`);
  }
  return tip;
}

/** What the owner already read and agreed to push all the same. */
export interface Allowed {
  sensitive?: boolean;
  check?: boolean;
}

/**
 * Everything that keeps commit `sha` from being pushed without the owner's
 * second yes: files that run in CI and builds, and what the independent check
 * said. One error names both, so the dashboard shows them together.
 */
async function heldFor(repoRoot: string, run: RunRecord, sha: string, allowed: Allowed): Promise<PrError | null> {
  // Fails closed: without a checked base and a readable diff, nothing goes out,
  // not even with "push anyway".
  const { names: risky, files } = await sensitivePaths(repoRoot, run, sha);
  // "Push anyway" is about the commit the check read. For any other commit there is nothing to wave through.
  if (checkIsStale(run, sha)) throw new PrError(409, "check_stale", `${checkHold(run, sha)} Nothing was pushed: start a new attempt so the check reads this commit.`);
  const heldFiles = risky.length > 0 && !allowed.sensitive;
  const check = allowed.check ? null : checkHold(run, sha);
  if (!heldFiles && !check) return null;
  const message = heldFiles
    ? `The branch changes files that run in CI, in builds or steer later agents: ${risky.slice(0, 8).join(", ")}${risky.length > 8 ? " and more" : ""}. Read the diff first.`
    : CHECK_HELD_MESSAGE;
  return new PrError(409, heldFiles ? "sensitive_paths" : "check_held", message, heldFiles ? files : undefined, check ?? undefined);
}

/**
 * What would hold this run's push right now, for the end of a run: the same
 * answer the first click on "Push and open PR" would get. Null: nothing.
 */
export async function heldBack({ repoRoot, run }: { repoRoot: string; run: RunRecord }): Promise<PrProblem | null> {
  return (await heldFor(repoRoot, run, await pinnedTip(repoRoot, run), {}))?.problem() ?? null;
}

/**
 * Returns the PR url and the commit that was pushed. Throws PrError with a
 * message fit for the dashboard.
 */
export async function pushAndOpenPr({ repoRoot, run, allowed = {} }: { repoRoot: string; run: RunRecord; allowed?: Allowed }): Promise<{ url: string; sha: string }> {
  if (run.status !== "done") throw new PrError(409, "not_done", "Only finished runs can open a PR");
  if (run.prUrl) throw new PrError(409, "pr_exists", "This run already has a PR");
  if (!run.commits?.length) throw new PrError(409, "no_commits", "The run made no commits");
  const branch = run.branch;
  if (typeof branch !== "string" || !branchRe.test(branch)) throw new PrError(400, "bad_branch", "Unexpected branch name");

  const sha = await pinnedTip(repoRoot, run);
  const held = await heldFor(repoRoot, run, sha, allowed);
  if (held) throw held;

  // A plain push only: never force. If the remote branch moved, a human decides.
  // The commit id, not the branch name: exactly what was checked goes out.
  try {
    await safeGit(repoRoot, pushArgs(branch, sha), { timeout: 600_000 });
  } catch (err) {
    throw new PrError(502, "push_failed", `git push failed: ${firstLine(err)}`);
  }

  const existing = await exec(
    "gh",
    ["pr", "list", "--head", branch, "--base", BASE, "--state", "open", "--json", "url", "--jq", ".[0].url"],
    { cwd: repoRoot },
  ).then((r) => r.stdout.trim(), () => "");
  if (existing) return { url: existing, sha };

  try {
    const child = exec(
      "gh",
      ["pr", "create", "--base", BASE, "--head", branch, "--title", prTitle(run), "--body-file", "-"],
      { cwd: repoRoot },
    );
    // gh may exit before reading stdin; an unhandled EPIPE would crash the server.
    child.child.stdin?.on("error", () => {});
    child.child.stdin?.end(prBody(run));
    const { stdout } = await child;
    const url = stdout.trim().split("\n").pop() ?? "";
    if (!/^https:\/\/github\.com\/.+\/pull\/\d+$/.test(url)) {
      throw new Error(`unexpected gh output: ${url}`);
    }
    return { url, sha };
  } catch (err) {
    throw new PrError(502, "pr_failed", `Opening the PR failed: ${firstLine(err)}`);
  }
}

export const pushArgs = (branch: string, sha: string): string[] => ["push", "--no-recurse-submodules", "origin", `${sha}:refs/heads/${branch}`];

function firstLine(err: unknown): string {
  const text = failureText(err).trim();
  return text.split("\n").find((l) => l.trim()) ?? "unknown error";
}
