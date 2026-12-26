// What a run changed so far, down to the lines. While its sandbox is up this
// is the code as it is being written, commits or not; later it is the branch.
//
// The working tree belongs to the agents, so git reads it inside their
// sandbox: git on this computer would follow filters and nested repos they
// may have put there.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { branchRe, dataDir as configuredDataDir } from "../config.mts";
import { worktreeDirFor } from "../lib/run-clone.mts";
import { isRefName, isSha, safeGitArgs, safeGitEnv } from "../lib/safe-git.mts";
import type { RunRecord } from "../types.mts";

/** Runs a command and gives its output; the tests pass their own. */
export type Exec = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

/** A changed file as the Changes tab lists it. */
export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
  editedAt: string | null;
}

// What of a run this file reads. Each field is checked before it becomes an argument.
type ChangesRun = Pick<RunRecord, "id" | "status" | "branch" | "base" | "baseSha">;

const execP = promisify(execFile);
// Only git gets the scrubbed environment; docker keeps the server's own.
const runCommand: Exec = (cmd, args) => execP(cmd, args, { timeout: 15_000, maxBuffer: 16 * 1024 * 1024, ...(cmd === "git" ? { env: safeGitEnv() } : {}) });

export const PATCH_MAX = 200_000;
const FILES_MAX = 500;
const PATH_MAX = 1000;

export class ChangesError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// A copy of the index takes in new files, so the one the agents use is never
// touched or locked. It keeps its date: git trusts what it knows about files
// older than that. $1: the base commit. $2: a file, for its patch.
export const IN_SANDBOX = `
index=$(git rev-parse --git-path index) && base=$(git merge-base "$1" HEAD) && dir=$(mktemp -d) || exit 1
trap 'rm -rf "$dir"' EXIT
trap 'exit 1' HUP INT TERM PIPE
export GIT_INDEX_FILE="$dir/index" GIT_OPTIONAL_LOCKS=0
cp -p "$index" "$GIT_INDEX_FILE" && git add -A -N . 2>/dev/null
if [ -n "$2" ]; then
  git diff --no-renames --no-color "$base" -- ":(literal)$2" > "$dir/out" || exit 1
  head -c ${PATCH_MAX + 1} "$dir/out"
  exit 0
fi
git diff --numstat -z --no-renames "$base" > "$dir/out" && git diff --name-only -z --no-renames --diff-filter=d "$base" > "$dir/names" || exit 1
cat "$dir/out"
xargs -0 -r stat --printf '%Y\\t%n\\0' -- < "$dir/names" 2>/dev/null
exit 0`;

// numstat gives "added removed path", stat gives "seconds path".
export function parseChanges(raw: string): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const entry of raw.split("\0").filter(Boolean)) {
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (stat) {
      files.set(stat[3], { path: stat[3], added: Number(stat[1]) || 0, removed: Number(stat[2]) || 0, binary: stat[1] === "-", editedAt: null });
      continue;
    }
    const time = /^(\d+)\t([\s\S]+)$/.exec(entry);
    const known = time ? files.get(time[2]) : undefined;
    if (time && known) known.editedAt = new Date(Number(time[1]) * 1000).toISOString();
  }
  return [...files.values()];
}

// The base is the commit the host recorded for the run. Runs from before
// that have only the ref name, which then has to look like one. Both end up
// as git arguments, so nothing else passes.
function baseOf(run: ChangesRun): string {
  if (isSha(run.baseSha)) return run.baseSha;
  if (run.baseSha == null && isRefName(run.base)) return run.base;
  throw new ChangesError(400, "bad_run", "This run has no usable base to compare with");
}

async function sandboxOf(run: ChangesRun, branch: string, dataDir: string, exec: Exec): Promise<string | null> {
  if (run.status !== "running") return null;
  // The sandbox is the container that has the run's worktree mounted.
  let tree;
  try {
    tree = worktreeDirFor(dataDir, run.id, branch);
  } catch {
    throw new ChangesError(400, "bad_run", "This run has no usable id");
  }
  const { stdout } = await exec("docker", ["ps", "-q", "--filter", `volume=${tree}`]).catch(() => ({ stdout: "" }));
  return stdout.trim().split("\n")[0] || null;
}

async function read(run: ChangesRun, { repoRoot, dataDir }: { repoRoot: string; dataDir: string }, exec: Exec, file = ""): Promise<{ live: boolean; raw: string }> {
  const branch = run.branch;
  if (typeof branch !== "string" || !branchRe.test(branch)) throw new ChangesError(400, "bad_run", "This run has no agent branch");
  const base = baseOf(run);
  const box = await sandboxOf(run, branch, dataDir, exec);
  if (box) {
    // The time limit sits inside: ending docker exec here would leave the work
    // running there.
    const live = await exec("docker", ["exec", box, "timeout", "12", "sh", "-c", IN_SANDBOX, "sh", base, file]).catch(() => null);
    if (live) return { live: true, raw: live.stdout };
    // The branch lacks what is not committed yet, so it only stands in once
    // the sandbox is really gone.
    if (await sandboxOf(run, branch, dataDir, exec)) throw new ChangesError(503, "sandbox_busy", "The sandbox is too busy to look right now.");
  }
  // The owner's repo, with the commits the host fetched out of the run's clone.
  const diff = ["-C", repoRoot, ...safeGitArgs(), "diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", ...(file ? [] : ["--numstat", "-z"]), `${base}...refs/heads/${branch}`, "--", ...(file ? [`:(literal)${file}`] : [])];
  const done = await exec("git", diff).catch(() => null);
  if (done) return { live: false, raw: done.stdout };
  // The branch comes with the sandbox.
  if (run.status === "queued" || run.status === "running") return { live: false, raw: "" };
  throw new ChangesError(404, "no_branch", "The branch of this run is gone");
}

export class RunChanges {
  repoRoot: string;
  dataDir: string;
  exec: Exec;
  reading: Map<string, Promise<{ live: boolean; raw: string }>>;
  constructor({ repoRoot, dataDir = configuredDataDir, exec = runCommand }: { repoRoot: string; dataDir?: string; exec?: Exec }) {
    this.repoRoot = repoRoot;
    this.dataDir = dataDir;
    this.exec = exec;
    this.reading = new Map();
  }

  // Several open pages share one look at the sandbox.
  look(run: ChangesRun, file?: string): Promise<{ live: boolean; raw: string }> {
    const key = JSON.stringify([run.id, file ?? null]);
    let going = this.reading.get(key);
    if (!going) {
      going = read(run, this, this.exec, file).finally(() => this.reading.delete(key));
      this.reading.set(key, going);
    }
    return going;
  }

  async files(run: ChangesRun): Promise<{ live: boolean; total: number; files: ChangedFile[] }> {
    const { live, raw } = await this.look(run);
    const all = parseChanges(raw);
    return { live, total: all.length, files: all.slice(0, FILES_MAX) };
  }

  // `file` is the path a request named.
  async patch(run: ChangesRun, file: unknown): Promise<{ patch: string; cut: boolean }> {
    if (typeof file !== "string" || !file || file.length > PATH_MAX || file.includes("\0")) throw new ChangesError(400, "bad_path", "Name one changed file");
    const { raw } = await this.look(run, file);
    return { patch: raw.slice(0, PATCH_MAX), cut: raw.length > PATCH_MAX };
  }
}
