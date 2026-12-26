// Pushes an agent branch and opens its PR against the base branch. Runs on the host
// only: the sandbox never holds GitHub credentials. Used by the dashboard's
// "Push and open PR" button and by auto PR mode at the end of a run.

import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { branchRe, config } from "./config.mjs";

const exec = promisify(execFile);
const BASE = config.baseBranch;

export class PrError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Issue titles start with the scope tag ("[BACKEND] ..."); the PR template
// wants "[AREA][TYPE] title".
export function prTitle(run) {
  const tag = run.title.match(/^\[([^\]]+)\]\s*/);
  const area = (tag?.[1] ?? "BACKEND").toUpperCase().replace(/[\s_]+/g, " ");
  const bare = tag ? run.title.slice(tag[0].length) : run.title;
  // Agent commits mix types (test, fix, review fixes); the strongest wins.
  const types = run.commits.map((c) => c.subject.match(/^(\w+)\(/)?.[1]);
  const type = ["feat", "fix", "perf", "refactor"].find((t) => types.includes(t)) ?? "chore";
  return `[${area}][${type.toUpperCase()}] ${bare} (${run.id})`;
}

function walkthroughNotes(run) {
  if (!run.phases.some((p) => p.key === "walkthrough")) return "- Not tried on the running app: the workflow had no walkthrough step.";
  const last = run.rounds?.at(-1);
  if (!last) return "- No walkthrough result.";
  const mark = { pass: "[x]", fail: "[ ] FAILED:", human: "[ ] needs a human:" };
  const fixes = run.rounds.length > 1 ? `\n- Fix rounds: ${run.rounds.length - 1}` : "";
  return `- Walkthrough (round ${last.round}, real requests against the branch):${fixes}\n${last.checks
    .map((c) => `  - ${mark[c.result] ?? "[ ]"} ${c.step}`)
    .join("\n")}`;
}

export function prBody(run) {
  const phase = (key) => run.phases.find((p) => p.key === key);
  const writer = phase("implement")?.model ?? "unknown";
  const reviewed = phase("review") ? `reviewed by ${phase("review").model ?? "unknown"}, both autonomous` : "not reviewed, the workflow had no review step";
  const notes = [phase("implement"), phase("review")]
    .filter((p) => p?.summary)
    .map((p) => `**${p.label} (${p.model}):**\n${p.summary}`)
    .join("\n\n");
  return `## What
${run.commits.map((c) => `- ${c.subject} (${c.sha.slice(0, 9)})`).join("\n")}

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

// Paths that run with secrets or change how builds and agents run. Pushing
// them triggers CI with repo secrets before any human has read the diff, so
// they never go out automatically and need an explicit "push anyway".
const SENSITIVE = [
  /^\.github\//,
  /^\.sandcastle\//,
  /^\.claude\//,
  /^\.mcp\.json$/,
  /(^|\/)Dockerfile[^/]*$/,
  /^docker\//,
  /(^|\/)package\.json$/,
  /(^|\/)\.npmrc$/,
  /^android\/.*\.(gradle|kts|properties)$/,
  /^ios\/(fastlane|.*\.xcconfig$)/,
  ...config.sensitivePaths.map((p) => new RegExp(p)),
];

async function sensitivePaths(repoRoot, branch) {
  const out = await git(repoRoot, ["diff", "--name-only", `origin/${BASE}...${branch}`]);
  return out.split("\n").filter((f) => f && SENSITIVE.some((re) => re.test(f)));
}

async function git(repoRoot, args) {
  return (await exec("git", ["-C", repoRoot, ...args])).stdout.trim();
}

// Returns the PR url. Throws PrError with a message fit for the dashboard.
export async function pushAndOpenPr({ repoRoot, run, allowSensitive = false }) {
  if (run.status !== "done") throw new PrError(409, "not_done", "Only finished runs can open a PR");
  if (run.prUrl) throw new PrError(409, "pr_exists", "This run already has a PR");
  if (!run.commits?.length) throw new PrError(409, "no_commits", "The run made no commits");
  if (!branchRe.test(run.branch)) throw new PrError(400, "bad_branch", "Unexpected branch name");

  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}`]);
  } catch {
    throw new PrError(404, "branch_missing", `Branch ${run.branch} no longer exists`);
  }

  await git(repoRoot, ["fetch", "--quiet", "origin", BASE]).catch(() => {});
  const risky = await sensitivePaths(repoRoot, run.branch);
  if (risky.length && !allowSensitive) {
    throw new PrError(
      409,
      "sensitive_paths",
      `The branch changes files that run in CI or build tooling: ${risky.slice(0, 8).join(", ")}${risky.length > 8 ? " and more" : ""}. Read the diff first.`,
    );
  }

  // A plain push only: never force. If the remote branch moved, a human decides.
  try {
    await git(repoRoot, ["push", "-u", "origin", `${run.branch}:${run.branch}`]);
  } catch (err) {
    throw new PrError(502, "push_failed", `git push failed: ${firstLine(err)}`);
  }

  const existing = await exec(
    "gh",
    ["pr", "list", "--head", run.branch, "--base", BASE, "--state", "open", "--json", "url", "--jq", ".[0].url"],
    { cwd: repoRoot },
  ).then((r) => r.stdout.trim(), () => "");
  if (existing) return existing;

  try {
    const child = exec(
      "gh",
      ["pr", "create", "--base", BASE, "--head", run.branch, "--title", prTitle(run), "--body-file", "-"],
      { cwd: repoRoot },
    );
    // gh may exit before reading stdin; an unhandled EPIPE would crash the server.
    child.child.stdin.on("error", () => {});
    child.child.stdin.end(prBody(run));
    const { stdout } = await child;
    const url = stdout.trim().split("\n").pop() ?? "";
    if (!/^https:\/\/github\.com\/.+\/pull\/\d+$/.test(url)) {
      throw new Error(`unexpected gh output: ${url}`);
    }
    return url;
  } catch (err) {
    throw new PrError(502, "pr_failed", `Opening the PR failed: ${firstLine(err)}`);
  }
}

function firstLine(err) {
  const text = String(err?.stderr || err?.message || err).trim();
  return text.split("\n").find((l) => l.trim()) ?? "unknown error";
}
