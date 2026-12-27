import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cloneDirFor, createBranchDoor, createRunClone, dropLinkedPaths, sealRunClone, fetchAgentBranch, fetchAgentBranchSync, removeRunClone, retireRunClone, sweepClones, worktreeDirFor } from "../src/lib/run-clone.mts";
import { isSha } from "../src/lib/safe-git.mts";

const ID = "DEMO-1";
const BRANCH = "agent/demo-1";
const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, ...who }, stdio: "pipe" }).toString().trim();

async function commit(dir, file, text, message) {
  await writeFile(path.join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

// The owner's repo with a real remote, three commits deep.
async function project() {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const remote = path.join(dir, "remote.git");
  const repoRoot = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
  for (const n of [1, 2, 3]) await commit(repoRoot, `f${n}.txt`, `${n}\n`, `c${n}`);
  git(repoRoot, "remote", "add", "origin", remote);
  git(repoRoot, "push", "-q", "origin", "main");
  const opts = { repoRoot, dataDir: path.join(dir, "data"), issueId: ID, branch: BRANCH, baseBranch: "main" };
  return { dir, remote, repoRoot, opts };
}

// What Sandcastle does in the clone: a worktree on the agent branch.
function sandboxTree(clone, opts, fresh = true) {
  const tree = worktreeDirFor(opts.dataDir, opts.issueId, opts.branch);
  git(clone.dir, "worktree", "add", "-q", ...(fresh ? ["-b", opts.branch, tree, "origin/main"] : [tree, opts.branch]));
  return tree;
}

test("a run's clone is shallow, has no remote and no trace of the owner's repo", async () => {
  const { repoRoot, opts } = await project();
  const clone = await createRunClone(opts);
  assert.equal(clone.dir, cloneDirFor(opts.dataDir, ID));
  assert.ok(isSha(clone.baseSha));
  assert.equal(clone.baseSha, git(repoRoot, "rev-parse", "refs/remotes/origin/main"));
  assert.equal(git(clone.dir, "rev-parse", "HEAD"), clone.baseSha);
  assert.equal(git(clone.dir, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(git(clone.dir, "rev-list", "--count", "origin/main"), "1");
  assert.equal(git(clone.dir, "remote"), "");
  assert.deepEqual(await readdir(clone.dir), [".git"]);
  await assert.rejects(access(path.join(clone.dir, ".git", "FETCH_HEAD")));
  await assert.rejects(access(path.join(clone.dir, ".git", "objects", "info", "alternates")));
  assert.ok(!(await readFile(path.join(clone.dir, ".git", "config"), "utf8")).includes(repoRoot));
  // The agents' prompts compare with origin/<base>.
  sandboxTree(clone, opts);
  await assert.rejects(createRunClone(opts), (err) => err.code === "clone_exists");
});

test("more history comes along only when the config asks for it", async () => {
  const { opts } = await project();
  const clone = await createRunClone({ ...opts, depth: 2 });
  assert.equal(git(clone.dir, "rev-list", "--count", "origin/main"), "2");
  await assert.rejects(createRunClone({ ...opts, issueId: "DEMO-2", branch: "agent/demo-2", depth: 0 }), (err) => err.code === "bad_depth");
});

test("a base that cannot be fetched stops the run before anything is made", async () => {
  const { dir, repoRoot, opts } = await project();
  git(repoRoot, "remote", "set-url", "origin", path.join(dir, "gone.git"));
  await assert.rejects(createRunClone(opts), (err) => err.code === "base_fetch_failed" && /did not start/.test(err.message));
  await assert.rejects(access(cloneDirFor(opts.dataDir, ID)));
});

test("names that are not a run's are refused before they reach git or the disk", async () => {
  const { opts } = await project();
  for (const branch of ["main", "agent/demo-1;x", "agent/other-1", "--upload-pack=x", "agent/demo-1/../../x"]) {
    await assert.rejects(createRunClone({ ...opts, branch }), (err) => err.code === "bad_branch", branch);
    await assert.rejects(fetchAgentBranch({ ...opts, branch }), (err) => err.code === "bad_branch", branch);
    assert.throws(() => fetchAgentBranchSync({ ...opts, branch }), (err) => err.code === "bad_branch", branch);
  }
  for (const issueId of ["../x", "demo-1", "DEMO-1/..", "", "OTHER-1"]) {
    assert.throws(() => cloneDirFor(opts.dataDir, issueId), (err) => err.code === "bad_id", issueId);
    await assert.rejects(removeRunClone({ dataDir: opts.dataDir, issueId }), (err) => err.code === "bad_id", issueId);
  }
  await assert.rejects(createRunClone({ ...opts, baseBranch: "--all" }), (err) => err.code === "bad_base");
});

test("only the agent branch comes out of a clone, whatever else the agent made there", async () => {
  const { repoRoot, opts } = await project();
  const clone = await createRunClone(opts);
  assert.equal(await fetchAgentBranch(opts), null);
  const tree = sandboxTree(clone, opts);
  assert.equal(await fetchAgentBranch({ ...opts, force: true }), clone.baseSha);
  const made = await commit(tree, "new.txt", "n\n", "a1");
  // An agent moving the base, another branch and a tag in its own clone.
  git(clone.dir, "update-ref", "refs/remotes/origin/main", made);
  git(clone.dir, "update-ref", "refs/heads/main", made);
  git(clone.dir, "update-ref", "refs/heads/agent/demo-2", made);
  git(clone.dir, "tag", "v9", made);
  const before = git(repoRoot, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((l) => !l.includes(BRANCH));
  assert.equal(await fetchAgentBranch({ ...opts, force: true }), made);
  const after = git(repoRoot, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter((l) => !l.includes(BRANCH));
  assert.deepEqual(after, before);
  assert.equal(git(repoRoot, "rev-parse", "--is-shallow-repository"), "false");
  assert.equal(git(repoRoot, "log", "--format=%s", "-2", BRANCH), "a1\nc3");
});

test("a later attempt builds on the branch and may never rewrite it", async () => {
  const { repoRoot, opts } = await project();
  const first = await createRunClone(opts);
  let tree = sandboxTree(first, opts);
  await commit(tree, "new.txt", "n\n", "a1");
  // The attempt that made the branch may still rewrite its own commits.
  await fetchAgentBranch({ ...opts, force: true });
  git(tree, "commit", "-q", "--amend", "-m", "a1 again");
  const kept = await fetchAgentBranch({ ...opts, force: true });
  assert.equal(kept, git(tree, "rev-parse", "HEAD"));
  assert.deepEqual(await retireRunClone(opts), { id: ID, action: "removed", reason: "its branch is in the repo" });

  // A fresh run on a branch that is already there is refused.
  await assert.rejects(createRunClone(opts), (err) => err.code === "branch_exists");

  // The base moves on; the next attempt still starts from where the branch left it.
  await commit(repoRoot, "f4.txt", "4\n", "c4");
  git(repoRoot, "push", "-q", "origin", "main");
  const second = await createRunClone({ ...opts, reuseBranch: true });
  assert.equal(second.baseSha, first.baseSha);
  assert.notEqual(second.remoteSha, first.baseSha);
  assert.equal(second.branchSha, kept);
  assert.equal(git(second.dir, "merge-base", "origin/main", BRANCH), first.baseSha);
  assert.equal(git(second.dir, "rev-list", "--count", BRANCH), "2");
  tree = sandboxTree(second, opts, false);
  git(tree, "commit", "-q", "--amend", "-m", "rewritten");
  await assert.rejects(fetchAgentBranch(opts), (err) => err.code === "non_fast_forward");
  assert.throws(() => fetchAgentBranchSync(opts), (err) => err.code === "non_fast_forward");
  assert.equal(git(repoRoot, "rev-parse", BRANCH), kept);
  git(tree, "reset", "-q", "--hard", kept);
  const added = await commit(tree, "more.txt", "m\n", "a2");
  fetchAgentBranchSync(opts);
  assert.equal(git(repoRoot, "rev-parse", BRANCH), added);

  await assert.rejects(createRunClone({ ...opts, issueId: "DEMO-3", branch: "agent/demo-3", reuseBranch: true }), (err) => err.code === "branch_missing");
});

test("a branch the owner has checked out is left alone, with a reason", async () => {
  const { dir, repoRoot, opts } = await project();
  const clone = await createRunClone(opts);
  const tree = sandboxTree(clone, opts);
  await fetchAgentBranch({ ...opts, force: true });
  await commit(tree, "new.txt", "n\n", "a1");
  git(repoRoot, "worktree", "add", "-q", path.join(dir, "held"), BRANCH);
  await assert.rejects(fetchAgentBranch({ ...opts, force: true }), (err) => err.code === "branch_checked_out" && /held/.test(err.message));
  // Its commits are not in the repo yet, so the clone stays.
  assert.equal((await retireRunClone(opts)).action, "kept");
  await access(clone.dir);
  assert.equal((await retireRunClone({ ...opts, force: true })).action, "removed");
});

test("the sweep clears clones of dead runs after saving their commits", async () => {
  const { dir, repoRoot, opts } = await project();
  const dead = await createRunClone(opts);
  const made = await commit(sandboxTree(dead, opts), "new.txt", "n\n", "a1");
  const alive = await createRunClone({ ...opts, issueId: "DEMO-2", branch: "agent/demo-2" });
  const root = path.dirname(dead.dir);
  await mkdir(path.join(root, "notes"));
  await writeFile(path.join(root, "DEMO-9"), "a file, not a clone\n");
  // A link out of the worktree must be dropped, never followed.
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "keep.txt"), "k\n");
  await symlink(outside, path.join(worktreeDirFor(opts.dataDir, ID, BRANCH), "node_modules"));

  const results = await sweepClones({ repoRoot, dataDir: opts.dataDir, isLive: (id) => id === "DEMO-2", linkedPaths: ["node_modules", "../../../escape"] });
  const by = Object.fromEntries(results.map((r) => [r.id, r.action]));
  assert.deepEqual(by, { "DEMO-1": "removed", "DEMO-2": "kept", "DEMO-9": "kept", notes: "kept" });
  assert.equal(git(repoRoot, "rev-parse", BRANCH), made);
  await assert.rejects(access(dead.dir));
  await access(alive.dir);
  await access(path.join(outside, "keep.txt"));
  assert.deepEqual(await sweepClones({ repoRoot, dataDir: path.join(dir, "no-data"), isLive: () => false }), []);
  assert.equal(await removeRunClone({ dataDir: opts.dataDir, issueId: "DEMO-2" }), true);
  assert.equal(await removeRunClone({ dataDir: opts.dataDir, issueId: "DEMO-2" }), false);
});

test("a clone whose git dir points at other folders is not fetched from", async () => {
  const { dir, repoRoot, opts } = await project();
  const clone = await createRunClone(opts);
  const made = await commit(sandboxTree(clone, opts), "new.txt", "n\n", "a1");
  assert.equal(await fetchAgentBranch({ ...opts, force: true }), made);
  await commit(worktreeDirFor(opts.dataDir, ID, BRANCH), "more.txt", "m\n", "a2");
  const gitDir = path.join(clone.dir, ".git");
  const elsewhere = path.join(dir, "elsewhere");
  await mkdir(elsewhere);

  const refused = async (what) => {
    for (const fetch of [() => fetchAgentBranch(opts), async () => fetchAgentBranchSync(opts)]) {
      await assert.rejects(fetch(), (err) => err.code === "clone_tampered" && /unchanged/.test(err.message) && err.message.includes(".git"), what);
    }
    assert.equal(git(repoRoot, "rev-parse", BRANCH), made, what);
  };
  // Each of these makes git read objects from a folder the agent names.
  for (const file of ["commondir", "objects/info/alternates", "objects/info/http-alternates"]) {
    await writeFile(path.join(gitDir, file), `${elsewhere}\n`);
    await refused(file);
    await rm(path.join(gitDir, file));
  }
  // A commondir that leaves the git dir by a relative path is refused too.
  for (const text of ["../\n", "./../other\n", ".git/../..\n"]) {
    await writeFile(path.join(gitDir, "commondir"), text);
    await refused(`commondir ${text.trim()}`);
    await rm(path.join(gitDir, "commondir"));
  }
  // Deep inside counts as well: refs or packs of another repo on this computer.
  for (const folder of ["objects", "refs", "refs/heads", "objects/pack", "objects/info"]) {
    await rename(path.join(gitDir, folder), path.join(gitDir, `${folder}.real`));
    await symlink(path.join(gitDir, `${folder}.real`), path.join(gitDir, folder));
    await refused(folder);
    await rm(path.join(gitDir, folder));
    await rename(path.join(gitDir, `${folder}.real`), path.join(gitDir, folder));
  }
  await rename(gitDir, path.join(clone.dir, "git.real"));
  await symlink(path.join(clone.dir, "git.real"), gitDir);
  await refused(".git");
  // Such a clone is kept, with the reason, until the owner decides.
  const kept = await retireRunClone(opts);
  assert.equal(kept.action, "kept");
  assert.match(kept.reason, /is a link/);
  await rm(gitDir);
  await rename(path.join(clone.dir, "git.real"), gitDir);
  assert.equal(git(repoRoot, "log", "--format=%s", "-1", await fetchAgentBranch(opts)), "a2");
});

test("the commondir that Sandcastle writes into a clone does not stop the fetch", async () => {
  const { opts } = await project();
  const clone = await createRunClone(opts);
  await writeFile(path.join(clone.dir, ".git", "commondir"), "./\n");
  const made = await commit(sandboxTree(clone, opts), "new.txt", "n\n", "a1");
  assert.equal(await fetchAgentBranch({ ...opts, force: true }), made);
});

test("dropping linked paths never reaches through a link on the way", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const tree = path.join(root, "tree");
  const outside = path.join(root, "outside");
  await mkdir(path.join(tree, "app"), { recursive: true });
  await mkdir(outside);
  // The owner's own folder holds a link of its own.
  await symlink("/etc/hostname", path.join(outside, "node_modules"));
  await symlink(outside, path.join(tree, "vendor"));
  await symlink(outside, path.join(tree, "node_modules"));
  await symlink(outside, path.join(tree, "app", "node_modules"));
  await writeFile(path.join(tree, "plain"), "a file\n");

  await dropLinkedPaths(tree, ["node_modules", "app/node_modules", "vendor/node_modules", "plain", "missing", "../outside/node_modules"]);
  const there = async (p) => Boolean(await lstat(p).catch(() => null));
  assert.equal(await there(path.join(tree, "node_modules")), false);
  assert.equal(await there(path.join(tree, "app", "node_modules")), false);
  // Behind the "vendor" link: not inside the worktree, so not touched.
  assert.equal(await there(path.join(outside, "node_modules")), true);
  assert.equal(await there(path.join(tree, "plain")), true);

  // A worktree that is itself a link is not gone into at all.
  const fake = path.join(root, "fake-tree");
  await symlink(outside, fake);
  await dropLinkedPaths(fake, ["node_modules"]);
  assert.equal(await there(path.join(outside, "node_modules")), true);
});

test("the branch door: one fetch at a time, the agent's way in ends first, and nothing after the last", async () => {
  const log = [];
  let tip = 0;
  let release;
  let slow = false;
  const door = createBranchDoor(async () => {
    const mine = `sha-${++tip}`;
    log.push(`start ${mine}`);
    if (slow) await new Promise((r) => (release = r));
    log.push(`end ${mine}`);
    return mine;
  });
  assert.equal(await door.bringOut(), "sha-1");
  assert.equal(await door.bringOutForAgent(), "sha-2");

  // A build's fetch that is under way when the run moves on lands before the last one.
  slow = true;
  const fromBuild = door.bringOutForAgent();
  await new Promise((r) => setImmediate(r));
  slow = false;
  door.endAgentAccess();
  const refusedBuild = door.bringOutForAgent();
  const last = door.last();
  assert.equal(door.closed, false);
  release();
  assert.equal(await fromBuild, "sha-3");
  await assert.rejects(refusedBuild, (err) => err.code === "door_closed");
  assert.equal(await last, "sha-4");
  assert.equal(door.closed, true);
  assert.deepEqual(log, ["start sha-1", "end sha-1", "start sha-2", "end sha-2", "start sha-3", "end sha-3", "start sha-4", "end sha-4"]);

  for (const again of [door.bringOut, door.bringOutForAgent, door.last]) await assert.rejects(again(), (err) => err.code === "door_closed");
  assert.equal(tip, 4);

  // A last fetch that fails leaves the door open, so the commits can still be saved.
  let fail = true;
  const shaky = createBranchDoor(async () => {
    if (fail) throw new Error("fetch failed");
    return "sha-9";
  });
  await assert.rejects(shaky.last(), /fetch failed/);
  assert.equal(shaky.closed, false);
  fail = false;
  assert.equal(await shaky.bringOut(), "sha-9");
});

test("after a run's last fetch nothing comes out of its clone again, also not for a cleanup", async () => {
  const { repoRoot, opts } = await project();
  const clone = await createRunClone(opts);
  const tree = sandboxTree(clone, opts);
  const checked = await commit(tree, "new.txt", "n\n", "a1");
  const door = createBranchDoor(() => fetchAgentBranch({ ...opts, force: true }), () => sealRunClone(opts));
  assert.equal(await door.last(), checked);

  // What a process left in the sandbox commits while the report is written.
  await commit(tree, "late.txt", "l\n", "never checked");
  assert.equal(await fetchAgentBranch({ ...opts, force: true }), checked);
  fetchAgentBranchSync({ ...opts, force: true });
  // The agent also locked a folder, so a plain remove fails.
  await mkdir(path.join(tree, "locked", "deep"), { recursive: true });
  await writeFile(path.join(tree, "locked", "deep", "f"), "x");
  await chmod(path.join(tree, "locked", "deep"), 0o500);
  await chmod(path.join(tree, "locked"), 0o500);
  // The sweep of a later process: the clone goes, the branch stays.
  const results = await sweepClones({ repoRoot, dataDir: opts.dataDir, isLive: () => false });
  assert.deepEqual(results.map((r) => [r.id, r.action]), [[ID, "removed"]]);
  await assert.rejects(access(clone.dir));
  assert.equal(git(repoRoot, "rev-parse", BRANCH), checked);

  // The seal was about that clone only: the next attempt's commits come out.
  const next = await createRunClone({ ...opts, reuseBranch: true });
  const more = await commit(sandboxTree(next, opts, false), "more.txt", "m\n", "a2");
  assert.equal(await fetchAgentBranch(opts), more);
});
