import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { IN_SANDBOX, parseChanges, RunChanges } from "../src/server/changes.mts";

test("counts, binary files, edit times and odd names are read right", () => {
  const files = parseChanges("3\t1\tsrc/a b.js\0-\t-\tlogo.png\x002\t0\t12\tx.js\x001700000000\tsrc/a b.js\x00");
  assert.deepEqual(files.map((f) => [f.path, f.added, f.removed, f.binary]), [["src/a b.js", 3, 1, false], ["logo.png", 0, 0, true], ["12\tx.js", 2, 0, false]]);
  assert.equal(files[0].editedAt, "2023-11-14T22:13:20.000Z");
  assert.equal(files[1].editedAt, null);
});

test("a finished run shows its branch, one file at a time, and says when the branch is gone", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const git = (...args) => execFileSync("git", ["-C", repoRoot, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(repoRoot, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "a");
  git("checkout", "-qb", "agent/demo-1");
  await writeFile(path.join(repoRoot, "a.txt"), "two\n");
  await writeFile(path.join(repoRoot, "[b]*.txt"), "new\n");
  git("add", ".");
  git("commit", "-qm", "b");
  const changes = new RunChanges({ repoRoot });
  const run = { id: "DEMO-1", status: "done", base: "main", branch: "agent/demo-1" };
  const { live, files, total } = await changes.files(run);
  assert.deepEqual([live, total, files.map((f) => f.path).sort()], [false, 2, ["[b]*.txt", "a.txt"]]);
  const { patch, cut } = await changes.patch(run, "a.txt");
  assert.match(patch, /-one\n\+two/);
  assert.equal(cut, false);
  // A name is a name, never a pattern or an option.
  assert.doesNotMatch((await changes.patch(run, "[b]*.txt")).patch, /a\.txt/);
  assert.equal((await changes.patch(run, "--stat")).patch, "");
  await assert.rejects(changes.patch(run, ""), /Name one/);
  await assert.rejects(changes.files({ ...run, branch: "agent/demo-999" }), /gone/);
});

test("the look into the sandbox sees unsaved work and leaves no trace", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const temp = path.join(dir, "tmp");
  const repo = path.join(dir, "repo");
  await Promise.all([mkdir(temp), mkdir(repo)]);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
  const look = (...args) => execFileSync("sh", ["-c", IN_SANDBOX, "sh", ...args], { cwd: repo, env: { ...process.env, TMPDIR: temp }, stdio: "pipe" }).toString();
  git("init", "-q", "-b", "main");
  await Promise.all([writeFile(path.join(repo, "a.txt"), "one\n"), writeFile(path.join(repo, "gone.txt"), "x\n"), writeFile(path.join(repo, ".gitignore"), "secret.env\n")]);
  git("add", ".");
  git("commit", "-qm", "a");
  git("checkout", "-qb", "agent/demo-1");
  git("rm", "-q", "gone.txt");
  // Same length, right after the index was written.
  await Promise.all([writeFile(path.join(repo, "a.txt"), "two\n"), writeFile(path.join(repo, "new file.txt"), "n\n"), writeFile(path.join(repo, "secret.env"), "KEY\n")]);
  const index = await readFile(path.join(repo, ".git", "index"));
  const files = parseChanges(look("main", ""));
  assert.deepEqual(files.map((f) => [f.path, f.added, f.removed, Boolean(f.editedAt)]).sort(), [["a.txt", 1, 1, true], ["gone.txt", 0, 1, false], ["new file.txt", 1, 0, true]]);
  assert.match(look("main", "new file.txt"), /\+n/);
  assert.deepEqual(await readFile(path.join(repo, ".git", "index")), index);
  assert.deepEqual(await readdir(temp), []);
  assert.throws(() => look("no-such-base", ""));
  assert.deepEqual(await readdir(temp), []);
});

test("a busy sandbox is an error, never an older answer; a closed one falls back to the branch", async () => {
  const run = { id: "DEMO-1", status: "running", base: "main", branch: "agent/demo-1" };
  const make = (boxes) => {
    const calls = [];
    const exec = async (cmd, args) => {
      calls.push([cmd, args[0]].join(" "));
      if (cmd === "docker" && args[0] === "ps") return { stdout: boxes.shift() ?? "" };
      if (cmd === "docker") throw new Error("timeout");
      return { stdout: "1\t0\ta.txt\0" };
    };
    return { calls, changes: new RunChanges({ repoRoot: "/r", exec }) };
  };
  const busy = make(["box\n", "box\n"]);
  await assert.rejects(busy.changes.files(run), (e) => e.status === 503);
  assert.ok(!busy.calls.some((c) => c.startsWith("git")));
  const closed = make(["box\n", ""]);
  assert.deepEqual((await closed.changes.files(run)).files.map((f) => f.path), ["a.txt"]);
  const early = new RunChanges({ repoRoot: "/r", exec: async (cmd) => { if (cmd === "git") throw new Error("no branch"); return { stdout: "" }; } });
  assert.deepEqual(await early.files({ ...run, status: "queued" }), { live: false, total: 0, files: [] });
});

test("the finished view compares with the commit the host recorded, and takes nothing else as a base", async () => {
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push([cmd, ...args]);
    return { stdout: "1\t0\ta.txt\0" };
  };
  const changes = new RunChanges({ repoRoot: "/r", dataDir: "/d", exec });
  const sha = "c".repeat(40);
  const run = { id: "DEMO-1", status: "done", base: "origin/main", baseSha: sha, branch: "agent/demo-1" };
  await changes.files(run);
  assert.ok(seen[0].includes(`${sha}...refs/heads/agent/demo-1`));
  assert.ok(seen[0].includes("core.hooksPath=/dev/null") && seen[0].includes("core.fsmonitor=false"));
  // A running one is looked up by the worktree inside its own clone.
  await changes.files({ ...run, status: "running" });
  assert.ok(seen[1].includes("volume=/d/clones/DEMO-1/.sandcastle/worktrees/agent-demo-1"));
  assert.ok(seen[2][0] === "docker" && seen[2].includes(sha));
  const before = seen.length;
  for (const bad of [{ baseSha: "--output=/tmp/x" }, { baseSha: "origin/main" }, { baseSha: null, base: "--output=/tmp/x" }, { baseSha: null, base: "a..b" }, { branch: "main" }, { branch: "agent/demo-1 --all" }, { status: "running", id: "../x" }]) {
    await assert.rejects(changes.files({ ...run, ...bad }), (e) => e.status === 400, JSON.stringify(bad));
  }
  assert.equal(seen.length, before);
});
