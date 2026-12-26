// One private clone per run, so the only `.git` a sandbox ever sees is its own.
//
// The owner's repo is never mounted into a sandbox. The host makes a shallow
// clone under <dataDir>/clones/<ISSUE>, Sandcastle works in that, and the host
// fetches exactly one ref, refs/heads/agent/<id>, back out.
//
// Once a sandbox has run, everything in the clone is agent written. The host
// never runs git inside it after that point: it only fetches from it by URL,
// which makes git read it through upload-pack with the flags in safe-git.mjs.

import { existsSync, lstatSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { branchFor, branchRe, issueIdRe } from "../config.mjs";
import { FETCH_FLAGS, gitFileUrl, gitReason, isRefName, isSha, safeGit, safeGitSync } from "./safe-git.mjs";

export class CloneError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {string} dataDir */
export const clonesDir = (dataDir) => path.join(dataDir, "clones");

/** @param {string} dataDir @param {string} issueId */
export function cloneDirFor(dataDir, issueId) {
  // The id becomes a folder name that is later removed recursively.
  if (typeof issueId !== "string" || !issueIdRe.test(issueId)) throw new CloneError("bad_id", `Not a run id: ${String(issueId)}`);
  return path.join(clonesDir(dataDir), issueId);
}

/** Where Sandcastle puts the run's worktree: the folder mounted into the sandbox. */
export function worktreeDirFor(dataDir, issueId, branch) {
  checkBranch(branch);
  return path.join(cloneDirFor(dataDir, issueId), ".sandcastle", "worktrees", branch.replaceAll("/", "-"));
}

function checkBranch(branch) {
  if (typeof branch !== "string" || !branchRe.test(branch)) throw new CloneError("bad_branch", `Not an agent branch: ${String(branch)}`);
}

const isDir = async (p) => (await lstat(p).catch(() => null))?.isDirectory() ?? false;

/** True when the run has a clone on disk. */
export const hasRunClone = (dataDir, issueId) => isDir(path.join(cloneDirFor(dataDir, issueId), ".git"));

async function commitOf(repoDir, rev, untrusted = false) {
  const sha = await safeGit(repoDir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { untrusted }).catch(() => "");
  return isSha(sha) ? sha : null;
}

/**
 * Makes the clone a run works in. Fetches the base branch from the real remote
 * first and fails if that does not work: a run never starts from a base the
 * host could not check.
 *
 * `reuseBranch` is for a later attempt on the same issue: the agent branch the
 * owner's repo already holds goes into the clone too.
 *
 * Returns `baseSha`, the commit the work is measured against from here on. It
 * is the fetched tip of the base branch, or for a reused branch the point
 * where that branch left the base branch.
 *
 * @param {{ repoRoot: string, dataDir: string, issueId: string, branch: string, baseBranch: string, remote?: string, depth?: number, reuseBranch?: boolean }} o
 * @returns {Promise<{ dir: string, baseSha: string, remoteSha: string, branchSha: string | null }>}
 */
export async function createRunClone({ repoRoot, dataDir, issueId, branch, baseBranch, remote = "origin", depth = 1, reuseBranch = false }) {
  checkBranch(branch);
  if (!isRefName(baseBranch) || !isRefName(remote)) throw new CloneError("bad_base", `Not a branch this tool can clone: ${remote}/${baseBranch}`);
  if (!Number.isInteger(depth) || depth < 1) throw new CloneError("bad_depth", `"sandbox.cloneDepth" must be a whole number from 1 up, not ${depth}`);
  const dir = cloneDirFor(dataDir, issueId);
  if (await lstat(dir).catch(() => null)) throw new CloneError("clone_exists", `${dir} is still there from an earlier attempt. It must be cleared before a new one starts.`);

  const baseRefName = `refs/remotes/${remote}/${baseBranch}`;
  try {
    await safeGit(repoRoot, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", remote, `+refs/heads/${baseBranch}:${baseRefName}`]);
  } catch (err) {
    throw new CloneError("base_fetch_failed", `Could not fetch ${baseBranch} from ${remote}, so the run did not start (it would work from an old or unchecked base): ${gitReason(err)}`);
  }
  const remoteSha = await commitOf(repoRoot, baseRefName);
  if (!remoteSha) throw new CloneError("base_missing", `${remote}/${baseBranch} is not a commit in ${repoRoot} after fetching it`);

  const existing = await commitOf(repoRoot, `refs/heads/${branch}`);
  let baseSha = remoteSha;
  let ahead = 0;
  if (reuseBranch) {
    if (!existing) throw new CloneError("branch_missing", `Branch ${branch} no longer exists`);
    const fork = await safeGit(repoRoot, ["merge-base", remoteSha, existing]).catch(() => "");
    if (!isSha(fork)) throw new CloneError("no_common_history", `Branch ${branch} shares no history with ${remote}/${baseBranch}`);
    baseSha = fork;
    ahead = Number(await safeGit(repoRoot, ["rev-list", "--count", `${fork}..${existing}`]));
    if (!Number.isInteger(ahead)) throw new CloneError("clone_failed", `Could not count the commits on ${branch}`);
  } else if (existing) {
    // A fresh attempt may rewrite its own branch; one the host did not start must not be touched.
    throw new CloneError("branch_exists", `Branch ${branch} already exists. Delete it to rerun.`);
  }

  await mkdir(clonesDir(dataDir), { recursive: true, mode: 0o700 });
  // A seal is about the clone that was here before, never this new one.
  await rm(sealFile(dataDir, issueId), { force: true });
  try {
    // No template: the owner's hook templates have no place in a sandbox.
    await safeGit(null, ["init", "--quiet", "--template=", "--initial-branch=crewlead-unused", dir], { untrusted: true });
    // By URL and without a remote entry: no hardlinked or shared objects, and
    // nothing in the clone that names the owner's repo.
    const fetchIn = (refspec, deep) =>
      safeGit(dir, ["fetch", ...FETCH_FLAGS, `--depth=${deep}`, gitFileUrl(repoRoot), refspec], { untrusted: true, timeout: 600_000 });
    if (reuseBranch) {
      // A commit count is never less than the distance to the fork point, so
      // this depth always reaches it.
      await fetchIn(`+refs/heads/${branch}:refs/heads/${branch}`, ahead + depth);
      const got = await commitOf(dir, `refs/heads/${branch}`, true);
      if (got !== existing) throw new CloneError("clone_failed", `Branch ${branch} moved while it was being cloned. Start the attempt again.`);
      const reaches = await safeGit(dir, ["merge-base", "--is-ancestor", baseSha, got], { untrusted: true }).then(() => true, () => false);
      if (!reaches) throw new CloneError("clone_failed", `The clone of ${branch} does not reach the commit it started from (${baseSha.slice(0, 9)})`);
      // The agents' prompts name the base as <remote>/<branch>.
      await safeGit(dir, ["update-ref", baseRefName, baseSha], { untrusted: true });
    } else {
      await fetchIn(`+${baseRefName}:${baseRefName}`, depth);
      const got = await commitOf(dir, baseRefName, true);
      if (got !== remoteSha) throw new CloneError("clone_failed", `${remote}/${baseBranch} moved while it was being cloned. Start the run again.`);
    }
    // Detached and never checked out: Sandcastle adds the worktree the agents use.
    await safeGit(dir, ["update-ref", "--no-deref", "HEAD", baseSha], { untrusted: true });
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    if (err instanceof CloneError) throw err;
    throw new CloneError("clone_failed", `Could not make the run's clone in ${dir}: ${gitReason(err)}`);
  }
  return { dir, baseSha, remoteSha, branchSha: reuseBranch ? existing : null };
}

// `force` lets the branch be replaced. Only the attempt that created the
// branch passes it; later attempts must build on what is there.
function fetchOutArgs(cloneDir, branch, force) {
  return ["fetch", ...FETCH_FLAGS, gitFileUrl(cloneDir), `${force ? "+" : ""}refs/heads/${branch}:refs/heads/${branch}`];
}

// null: the clone has no such branch yet, which is not an error.
function fetchOutError(err, branch) {
  const text = String(err?.stderr || err?.message || err);
  if (/couldn't find remote ref/.test(text)) return null;
  if (/non-fast-forward/.test(text)) {
    return new CloneError("non_fast_forward", `The sandbox rewrote commits that ${branch} already had from an earlier attempt, so its work was not taken over. The branch on this computer is unchanged.`);
  }
  const held = /refusing to fetch into branch '[^']*' checked out at '([^']*)'/.exec(text);
  if (held) {
    return new CloneError("branch_checked_out", `Branch ${branch} is checked out at ${held[1]}, so the agents' commits could not be brought in. Switch that checkout to another branch.`);
  }
  if (err?.killed || err?.code === "ETIMEDOUT") return new CloneError("fetch_out_failed", `Fetching ${branch} out of the run's clone took too long`);
  return new CloneError("fetch_out_failed", `Could not bring ${branch} out of the run's clone: ${gitReason(err)}`);
}

// Each of these makes git read objects from another place.
const GIT_REDIRECTS = ["commondir", "objects/info/alternates", "objects/info/http-alternates"];

/**
 * Why a clone's git dir must not be fetched from, or null. The host made it
 * as plain folders and files; an agent can since have pointed any part of it
 * (refs, packs, a single object folder) at other folders of this computer,
 * and a fetch would then read those as the host's user. `list` reads one
 * folder with file types.
 */
function gitDirProblem(gitDir, top, list) {
  if (top.isSymbolicLink()) return `${gitDir} is a link`;
  if (!top.isDirectory()) return `${gitDir} is not a folder`;
  const folders = [gitDir];
  while (folders.length) {
    const dir = folders.pop();
    for (const entry of list(dir)) {
      const at = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) return `${at} is a link`;
      if (GIT_REDIRECTS.includes(path.relative(gitDir, at))) return `${at} points git at objects outside the clone`;
      if (entry.isDirectory()) folders.push(at);
    }
  }
  return null;
}

const tampered = (branch, problem) =>
  new CloneError("clone_tampered", `The run's clone was changed in a way this computer does not fetch from (${problem}), so the commits of ${branch} were not taken over. The branch on this computer is unchanged.`);

// Where a run notes that it took its last look into its clone. Outside the
// clone, which the sandbox can write to.
const sealFile = (dataDir, issueId) => path.join(dataDir, "sealed-clones", path.basename(cloneDirFor(dataDir, issueId)));

/**
 * Marks the run's clone as done with: nothing is fetched out of it again, by
 * this run, a later sweep or the next attempt. What it got after the run's
 * last fetch was never checked by any step.
 */
export async function sealRunClone({ dataDir, issueId }) {
  const file = sealFile(dataDir, issueId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${new Date().toISOString()}\n`);
}

/** @returns {string | null} the clone to fetch from, or null when there is none or it is sealed. */
function fetchOutSource(dataDir, issueId, branch) {
  checkBranch(branch);
  const dir = cloneDirFor(dataDir, issueId);
  if (existsSync(sealFile(dataDir, issueId))) return null;
  const gitDir = path.join(dir, ".git");
  const top = lstatSync(gitDir, { throwIfNoEntry: false });
  if (!top) return null;
  // Blocking on purpose: one pass, also usable from a signal handler.
  const problem = gitDirProblem(gitDir, top, (folder) => readdirSync(folder, { withFileTypes: true }));
  if (problem) throw tampered(branch, problem);
  return dir;
}

/**
 * Brings refs/heads/<branch>, and nothing else, from the run's clone into the
 * owner's repo. Returns the commit the branch is on there afterwards, or null
 * when neither the clone nor the owner's repo has the branch.
 *
 * @param {{ repoRoot: string, dataDir: string, issueId: string, branch: string, force?: boolean, timeout?: number }} o
 * @returns {Promise<string | null>}
 */
export async function fetchAgentBranch({ repoRoot, dataDir, issueId, branch, force = false, timeout = 120_000 }) {
  const dir = fetchOutSource(dataDir, issueId, branch);
  if (dir) {
    try {
      await safeGit(repoRoot, fetchOutArgs(dir, branch, force), { untrusted: true, timeout });
    } catch (err) {
      const problem = fetchOutError(err, branch);
      if (problem) throw problem;
    }
  }
  return commitOf(repoRoot, `refs/heads/${branch}`);
}

/**
 * The same for a signal handler: blocking and short, because nothing async
 * survives there. Does nothing when the clone is gone or sealed.
 * @param {{ repoRoot: string, dataDir: string, issueId: string, branch: string, force?: boolean, timeout?: number }} o
 */
export function fetchAgentBranchSync({ repoRoot, dataDir, issueId, branch, force = false, timeout = 20_000 }) {
  const dir = fetchOutSource(dataDir, issueId, branch);
  if (!dir) return;
  try {
    safeGitSync(repoRoot, fetchOutArgs(dir, branch, force), { untrusted: true, timeout });
  } catch (err) {
    const problem = fetchOutError(err, branch);
    if (problem) throw problem;
  }
}

/**
 * The one way a run's commits reach the owner's repo, with an end to it.
 *
 * The sandbox stays up while the report is collected and the PR is pushed,
 * and anything still running in it can keep committing. So fetches go one at
 * a time, the agent's own way in (a phone build) ends before the last steps,
 * and after `last()` the branch in the owner's repo no longer moves: what was
 * checked and reported is what gets pushed.
 *
 * @param {() => Promise<string | null>} fetchOut  Fetches and returns the branch's commit.
 * @param {() => Promise<void>} [seal]  Makes the end hold for other processes too (see sealRunClone).
 */
export function createBranchDoor(fetchOut, seal = async () => {}) {
  let queue = Promise.resolve();
  let closed = false;
  let agentMayAsk = true;
  /** @param {() => Promise<string | null>} fn @returns {Promise<string | null>} */
  const inTurn = (fn) => {
    const next = queue.then(fn);
    queue = next.then(() => {}, () => {});
    return next;
  };
  /** @returns {Promise<never>} */
  const refuse = async () => {
    throw new CloneError("door_closed", "The run is past its last step, so no more commits are taken over from the sandbox.");
  };
  return {
    /** A fetch the host itself decided on. */
    bringOut: () => inTurn(() => (closed ? refuse() : fetchOut())),
    /** A fetch a request from the sandbox asked for. */
    bringOutForAgent: () => inTurn(() => (closed || !agentMayAsk ? refuse() : fetchOut())),
    /** From here on the sandbox can no longer make this computer fetch. */
    endAgentAccess: () => void (agentMayAsk = false),
    /** The final fetch. Fetches already under way land before it, none after. */
    last: () =>
      inTurn(async () => {
        if (closed) return refuse();
        const tip = await fetchOut();
        // Closed even if the seal cannot be written: this process fetches no more.
        closed = true;
        await seal();
        return tip;
      }),
    get closed() {
      return closed;
    },
  };
}

/**
 * Removes the links at `linkedPaths` inside the worktree `tree`, and nothing
 * else. A path is only touched when the folder it sits in really is inside
 * the worktree: with a link on the way there, the "link" to drop would be a
 * file in some other folder of this computer.
 *
 * @param {string} tree @param {string[]} linkedPaths
 */
export async function dropLinkedPaths(tree, linkedPaths) {
  const root = await realpath(tree).catch(() => null);
  // A worktree that is itself a link is not one of ours.
  if (!root || root !== path.resolve(tree)) return;
  for (const link of linkedPaths) {
    const at = path.resolve(root, link);
    if (!at.startsWith(root + path.sep)) continue;
    const parent = await realpath(path.dirname(at)).catch(() => null);
    if (parent !== root && !parent?.startsWith(root + path.sep)) continue;
    const real = path.join(parent, path.basename(at));
    if ((await lstat(real).catch(() => null))?.isSymbolicLink()) await rm(real, { force: true });
  }
}

// Gives the owner back the rights on every real folder under `dir`. Links are
// never followed: chmod on one would change what it points at.
async function makeRemovable(dir) {
  const folders = [dir];
  while (folders.length) {
    const at = folders.pop();
    await chmod(at, 0o700).catch(() => {});
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) folders.push(path.join(at, entry.name));
    }
  }
}

/**
 * Deletes a run's clone. `linkedPaths` (config `sandbox.linkedPaths`) are
 * paths a project hook may have linked into a worktree from the owner's
 * checkout; such links are dropped first, though removal never follows links.
 *
 * @param {{ dataDir: string, issueId: string, linkedPaths?: string[] }} o
 * @returns {Promise<boolean>} whether there was a clone
 */
export async function removeRunClone({ dataDir, issueId, linkedPaths = [] }) {
  const dir = cloneDirFor(dataDir, issueId);
  const info = await lstat(dir).catch(() => null);
  if (!info) return false;
  const trees = path.join(dir, ".sandcastle", "worktrees");
  // The data folder itself may sit behind a link of the owner's making.
  const realTrees = await realpath(trees).catch(() => null);
  for (const tree of realTrees ? await readdir(realTrees).catch(() => []) : []) await dropLinkedPaths(path.join(realTrees, tree), linkedPaths);
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(async () => {
      // An agent can take its own folders' write bit away, and rm then fails.
      await makeRemovable(dir);
      await rm(dir, { recursive: true, force: true, maxRetries: 2 });
    });
  } catch (err) {
    throw new CloneError("remove_failed", `Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}. Delete the folder by hand.`);
  }
  await rm(sealFile(dataDir, issueId), { force: true });
  return true;
}

/**
 * Ends a clone that outlived its run (stopped, crashed, rebooted): what its
 * branch holds beyond the owner's repo is fetched out, then it is removed.
 * A clone whose commits could not be saved stays, unless `force` is set.
 *
 * Rewritten history is the exception: the branch in the owner's repo is the
 * record of what earlier steps produced, so it wins and the clone goes.
 *
 * @param {{ repoRoot: string, dataDir: string, issueId: string, branch?: string, linkedPaths?: string[], force?: boolean }} o
 * @returns {Promise<{ id: string, action: "none" | "removed" | "kept", reason: string }>}
 */
export async function retireRunClone({ repoRoot, dataDir, issueId, branch = branchFor(issueId), linkedPaths = [], force = false }) {
  const dir = cloneDirFor(dataDir, issueId);
  if (!(await lstat(dir).catch(() => null))) return { id: issueId, action: "none", reason: "no clone" };
  let reason = "its branch is in the repo";
  try {
    const sha = await fetchAgentBranch({ repoRoot, dataDir, issueId, branch });
    if (!sha) reason = "it held no branch";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const rewritten = err instanceof CloneError && err.code === "non_fast_forward";
    if (!rewritten && !force) return { id: issueId, action: "kept", reason: message };
    reason = `removed without its last commits: ${message}`;
  }
  await removeRunClone({ dataDir, issueId, linkedPaths });
  return { id: issueId, action: "removed", reason };
}

/**
 * Retires every clone whose run is not alive. Meant for server start and for
 * a periodic cleanup. `isLive(id)` says whether a run is queued or running.
 *
 * @param {{ repoRoot: string, dataDir: string, isLive: (id: string) => boolean | Promise<boolean>, linkedPaths?: string[], force?: boolean }} o
 * @returns {Promise<{ id: string, action: "none" | "removed" | "kept", reason: string }[]>}
 */
export async function sweepClones({ repoRoot, dataDir, isLive, linkedPaths = [], force = false }) {
  const results = [];
  const entries = await readdir(clonesDir(dataDir), { withFileTypes: true }).catch((err) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const entry of entries) {
    const id = entry.name;
    // Anything else in the folder was not put there by a run.
    if (!entry.isDirectory() || !issueIdRe.test(id)) {
      results.push({ id, action: "kept", reason: "not a run's clone" });
      continue;
    }
    if (await isLive(id)) {
      results.push({ id, action: "kept", reason: "its run is alive" });
      continue;
    }
    try {
      results.push(await retireRunClone({ repoRoot, dataDir, issueId: id, linkedPaths, force }));
    } catch (err) {
      results.push({ id, action: "kept", reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}
