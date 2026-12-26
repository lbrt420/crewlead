import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FETCH_FLAGS, gitFileUrl, gitReason, isRefName, isSha, safeGit, safeGitArgs, safeGitEnv, safeGitSync } from "../src/lib/safe-git.mts";

const pairs = (args) => {
  const out = new Map();
  for (let i = 0; i < args.length; i += 2) {
    assert.equal(args[i], "-c");
    const at = args[i + 1].indexOf("=");
    out.set(args[i + 1].slice(0, at), args[i + 1].slice(at + 1));
  }
  return out;
};

test("every host git call turns hooks and fsmonitor off and checks incoming objects", () => {
  const base = pairs(safeGitArgs());
  assert.equal(base.get("core.hooksPath"), "/dev/null");
  assert.equal(base.get("core.fsmonitor"), "false");
  assert.equal(base.get("transfer.fsckObjects"), "true");
  assert.equal(base.get("fetch.fsckObjects"), "true");
  assert.equal(base.get("protocol.file.allow"), "always");
  assert.equal(base.get("protocol.ext.allow"), "never");
  // The owner's own ssh and credential settings must keep working there.
  assert.ok(!base.has("core.sshCommand") && !base.has("credential.helper"));
});

test("an agent written repo gets no program from config and no network", () => {
  const all = pairs(safeGitArgs({ untrusted: true }));
  for (const [key, value] of pairs(safeGitArgs())) assert.equal(all.get(key), value);
  assert.equal(all.get("credential.helper"), "");
  assert.equal(all.get("core.sshCommand"), "false");
  assert.equal(all.get("diff.external"), "");
  assert.equal(all.get("gc.auto"), "0");

  const env = safeGitEnv({ untrusted: true, env: { PATH: "/bin", GIT_DIR: "/elsewhere", GIT_SSH_COMMAND: "evil" } });
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_ALLOW_PROTOCOL, "file");
  assert.equal(env.GIT_NO_LAZY_FETCH, "1");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.PATH, "/bin");
  assert.ok(!("GIT_DIR" in env) && !("GIT_SSH_COMMAND" in env));

  const plain = safeGitEnv({ env: { PATH: "/bin" } });
  assert.ok(!("GIT_CONFIG_NOSYSTEM" in plain) && !("GIT_ALLOW_PROTOCOL" in plain));
  assert.equal(plain.GIT_TERMINAL_PROMPT, "0");
});

test("fetches between a clone and the repo follow nothing the other side offers", () => {
  for (const flag of ["--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"]) assert.ok(FETCH_FLAGS.includes(flag));
  assert.equal(gitFileUrl("/a b/c"), "file:///a%20b/c");
});

test("commit ids and ref names are told from anything else", () => {
  assert.ok(isSha("a".repeat(40)));
  for (const bad of ["a".repeat(39), "A".repeat(40), "g".repeat(40), `${"a".repeat(40)}\n`, "origin/main", null, 7]) assert.ok(!isSha(bad), String(bad));
  for (const good of ["main", "origin/main", "release-1.2", "feat/x_y"]) assert.ok(isRefName(good), good);
  for (const bad of ["", "-main", "--upload-pack=x", "a..b", "a b", "a:b", "a~1", "a^", "x.lock", "x/", "@{u}", "+main", null]) assert.ok(!isRefName(bad), String(bad));
});

test("config an agent planted in a repo is not obeyed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const repo = path.join(dir, "repo");
  const marker = path.join(dir, "ran");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  await writeFile(path.join(repo, "a.txt"), "one\n");
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a"]);
  await appendFile(path.join(repo, ".git", "config"), `[core]\n\tfsmonitor = "touch ${marker};"\n\tpager = "touch ${marker};"\n`);
  assert.equal(await safeGit(repo, ["status", "--porcelain"], { untrusted: true }), "");
  assert.match(safeGitSync(repo, ["log", "--format=%s"], { untrusted: true }), /^a$/);
  await assert.rejects(access(marker));
  await assert.rejects(safeGit(repo, ["rev-parse", "--verify", "nope"]), (err) => /fatal/.test(gitReason(err)));
});
