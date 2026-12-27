import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FLAGGED_MAX, guardDiffArgs, isSensitivePath, parseRawDiff, PrError, pushAndOpenPr, pushArgs, riskyChanges, riskyFiles, sensitiveReason } from "../src/pr.mts";

const BRANCH = "agent/demo-1";
const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { env: { ...process.env, ...who }, stdio: "pipe" }).toString().trim();
const A = "a".repeat(40);
const B = "b".repeat(40);
const Z = "0".repeat(40);

test("the diff reader keeps every path, both ends of a rename included", () => {
  const raw = [
    `:100644 100644 ${A} ${B} M`, "src/a b.js",
    `:000000 100644 ${Z} ${A} A`, "new\tname.js",
    `:100644 000000 ${A} ${Z} D`, "old.js",
    `:100644 100644 ${A} ${A} R100`, ".github/workflows/ci.yml", "docs/ci.txt",
    `:100644 100644 ${A} ${B} C75`, "one.js", "two.js",
    `:000000 120000 ${Z} ${A} A`, "link",
    "",
  ].join("\0");
  const entries = parseRawDiff(raw);
  assert.deepEqual(entries.map((e) => [e.status, ...e.paths]), [
    ["M", "src/a b.js"],
    ["A", "new\tname.js"],
    ["D", "old.js"],
    ["R", ".github/workflows/ci.yml", "docs/ci.txt"],
    ["C", "one.js", "two.js"],
    ["A", "link"],
  ]);
  assert.deepEqual([entries[5].oldMode, entries[5].newMode], ["000000", "120000"]);
  assert.deepEqual(parseRawDiff(""), []);
  // Output it does not understand is an error, never an empty list.
  assert.throws(() => parseRawDiff("M\tsrc/a.js\n"));
  assert.throws(() => parseRawDiff(`:100644 100644 ${A} ${A} R100\0only-one-path\0`));
});

test("files that run in CI, builds and tools, or steer agents, are sensitive", () => {
  const sensitive = [
    ".github/workflows/ci.yml", ".sandcastle/Dockerfile", ".claude/settings.json", "app/.claude/skills/x/SKILL.md",
    ".mcp.json", "frontend/.mcp.json", "CLAUDE.md", "backend/CLAUDE.md", "AGENTS.md", "docs/AGENTS.md",
    ".husky/pre-commit", ".vscode/tasks.json", ".gitattributes", "sub/.gitattributes", ".gitmodules", ".env", "backend/.env.production",
    "Dockerfile", "backend/Dockerfile.dev", "api.dockerfile", "docker/entry.txt", "docker-compose.yml", "compose.yaml", "infra/docker-compose.prod.yml", "compose.override.yaml",
    "package.json", "frontend/package.json", "package-lock.json", "frontend/package-lock.json", "yarn.lock", "pnpm-lock.yaml", ".npmrc",
    "pubspec.yaml", "pubspec.lock", "packages/ui/pubspec.yaml",
    "android/build.gradle", "android/app/build.gradle.kts", "android/gradle.properties", "ios/fastlane/Fastfile", "ios/Flutter/Release.xcconfig",
    "ios/Podfile", "ios/Podfile.lock", "ios/Runner.xcodeproj/project.pbxproj", "ios/Runner.xcworkspace/contents.xcworkspacedata",
    "scripts/deploy.sh", "tool/run.BAT", "next.config.ts", "frontend/tailwind.config.js", "vitest.config.mts", "eslint.config.mjs", "jest.config.cjs", "Makefile",
  ];
  for (const file of sensitive) assert.ok(isSensitivePath(file), file);
  const plain = [
    "src/index.ts", "lib/main.dart", "README.md", "docs/claude.md", "backend/src/config.ts", "frontend/app/page.tsx", "src/docker/readme.md",
    "test/package.json.test.ts", "src/env.ts", "notes/docker-files.md", "src/shell.ts", "android/app/src/main/kotlin/App.kt", "ios/Runner/AppDelegate.swift",
    "src/config.js", "src/composer.yml", "lib/podfile_reader.dart",
  ];
  for (const file of plain) assert.ok(!isSensitivePath(file), file);
});

test("a rename out of a guarded folder, a new symlink and a submodule are all caught", () => {
  const moved = parseRawDiff([`:100644 000000 ${A} ${Z} D`, ".github/workflows/ci.yml", `:000000 100644 ${Z} ${A} A`, "docs/ci.txt", ""].join("\0"));
  assert.deepEqual(riskyChanges(moved), [".github/workflows/ci.yml"]);
  const renamed = parseRawDiff([`:100644 100644 ${A} ${A} R100`, "src/a.txt", "scripts/a.sh", ""].join("\0"));
  assert.deepEqual(riskyChanges(renamed), ["scripts/a.sh"]);
  const odd = parseRawDiff([`:000000 120000 ${Z} ${A} A`, "assets/key.pem", `:000000 160000 ${Z} ${A} A`, "vendor/lib", `:120000 120000 ${A} ${B} M`, "old-link", `:100644 100644 ${A} ${B} M`, "src/a.js", ""].join("\0"));
  // A link that only changes where it points is as much a link as a new one.
  assert.deepEqual(riskyChanges(odd), ["assets/key.pem (new symlink)", "vendor/lib (submodule)", "old-link (symlink with a new target)"]);
  const typeChange = parseRawDiff([`:100644 120000 ${A} ${B} T`, "notes.txt", `:120000 100644 ${A} ${B} T`, "was-link.txt", `:160000 160000 ${A} ${B} M`, "vendor/moved", ""].join("\0"));
  assert.deepEqual(riskyChanges(typeChange), ["notes.txt (new symlink)", "vendor/moved (submodule)"]);
});

test("each held back file comes as data too, with why it was flagged", () => {
  const reasons = {
    ".github/workflows/ci.yml": "CI", "codemagic.yaml": "CI", "CLAUDE.md": "agent instructions", "docs/AGENTS.md": "agent instructions", ".claude/settings.json": "agent settings",
    "package-lock.json": "lockfile", "pubspec.lock": "lockfile", "ios/Podfile.lock": "lockfile", "package.json": "packages", "pubspec.yaml": "packages", "Gemfile": "packages",
    ".env.production": "environment file", "Dockerfile": "container", "android/build.gradle": "phone build", "scripts/deploy.sh": "script", "vitest.config.mts": "build config",
  };
  for (const [file, reason] of Object.entries(reasons)) assert.equal(sensitiveReason(file), reason, file);
  assert.equal(sensitiveReason("src/index.ts"), null);

  const entries = parseRawDiff([
    `:100644 100644 ${A} ${B} M`, "CLAUDE.md",
    `:100644 100644 ${A} ${B} M`, "package-lock.json",
    `:000000 120000 ${Z} ${A} A`, "assets/key.pem",
    // Flagged twice: one row, both reasons.
    `:000000 120000 ${Z} ${A} A`, "scripts/run.sh",
    `:000000 160000 ${Z} ${A} A`, "vendor/lib",
    `:100644 100644 ${A} ${B} M`, "src/a.js",
    "",
  ].join("\0"));
  assert.deepEqual(riskyFiles(entries), [
    { path: "CLAUDE.md", reason: "agent instructions" },
    { path: "package-lock.json", reason: "lockfile" },
    { path: "assets/key.pem", reason: "new symlink" },
    { path: "scripts/run.sh", reason: "script, new symlink" },
    { path: "vendor/lib", reason: "submodule" },
  ]);
  // The sentence still names the same things as before.
  assert.deepEqual(riskyChanges(entries), ["CLAUDE.md", "package-lock.json", "assets/key.pem (new symlink)", "scripts/run.sh", "scripts/run.sh (new symlink)", "vendor/lib (submodule)"]);
});

test("the error keeps a bounded file list, and only a held back push has one", () => {
  const many = Array.from({ length: FLAGGED_MAX + 5 }, (_, i) => ({ path: `scripts/${i}.sh`, reason: "script" }));
  const held = new PrError(409, "sensitive_paths", "Read the diff first.", many);
  assert.equal(held.files.length, FLAGGED_MAX);
  assert.equal(held.filesTotal, FLAGGED_MAX + 5);
  assert.deepEqual(held.problem(), { code: "sensitive_paths", message: "Read the diff first.", files: many.slice(0, FLAGGED_MAX), filesTotal: FLAGGED_MAX + 5 });
  assert.deepEqual(new PrError(502, "push_failed", "git push failed").problem(), { code: "push_failed", message: "git push failed" });
});

test("CI of other hosts and build entry points are sensitive wherever they sit", () => {
  const sensitive = [
    "codemagic.yaml", "app/codemagic.yml", ".gitlab-ci.yml", ".circleci/config.yml", ".buildkite/pipeline.yml", "Jenkinsfile", "ci/Jenkinsfile.release",
    "azure-pipelines.yml", "bitbucket-pipelines.yml",
    "gradlew", "gradlew.bat", "android/gradlew", "app/android/gradlew.bat", "gradle/wrapper/gradle-wrapper.jar", "android/gradle/wrapper/gradle-wrapper.properties",
    "fastlane/Fastfile", "android/fastlane/Appfile", "ios/fastlane/Matchfile",
    "build.gradle", "settings.gradle.kts", "packages/native/build.gradle", "buildSrc/deps.gradle.kts",
    "Gemfile", "Gemfile.lock", "ios/Gemfile", "android/Gemfile.lock",
  ];
  for (const file of sensitive) assert.ok(isSensitivePath(file), file);
  const plain = [
    "docs/codemagic.md", "src/codemagic.yaml.ts", "notes/gitlab-ci.yml.md", "src/circleci/client.ts", "docs/jenkinsfile-notes.md", "src/MyJenkinsfile",
    "azure-pipelines.md", "src/pipelines.yml", "lib/gradle_helper.dart", "docs/gradle.md", "src/gradlew.ts", "tools/mygradlew", "gradle/notes.md",
    "src/wrapper/index.ts", "lib/fastlane.dart", "docs/fastlane.md", "Gemfile.md", "src/Gemfiles/list.ts", "lib/build.gradle.dart",
  ];
  for (const file of plain) assert.ok(!isSensitivePath(file), file);
});

test("the check and the push name one commit id, never the branch", () => {
  const tip = "c".repeat(40);
  const diff = guardDiffArgs(A, tip);
  assert.equal(diff.at(-1), `${A}...${tip}`);
  // A setting in a config must not hide a submodule that moved.
  assert.ok(diff.includes("--ignore-submodules=none"));
  for (const flag of ["--no-renames", "--no-ext-diff", "--no-textconv"]) assert.ok(diff.includes(flag), flag);
  assert.deepEqual(pushArgs(BRANCH, tip).slice(-2), ["origin", `${tip}:refs/heads/${BRANCH}`]);
  assert.ok(![...diff, ...pushArgs(BRANCH, tip)].some((a) => a.includes("--force") || a.startsWith("+")));
});

// The owner's repo with a remote and a finished run's branch on top of main.
async function finishedRun(change) {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const remote = path.join(dir, "remote.git");
  const repoRoot = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
  await mkdir(path.join(repoRoot, ".github", "workflows"), { recursive: true });
  await writeFile(path.join(repoRoot, ".github", "workflows", "ci.yml"), "on: push\n");
  await writeFile(path.join(repoRoot, "a.txt"), "one\n");
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-qm", "base");
  git(repoRoot, "remote", "add", "origin", remote);
  git(repoRoot, "push", "-q", "origin", "main");
  const baseSha = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "checkout", "-qb", BRANCH);
  await change(repoRoot);
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-qm", "feat(x): change");
  const sha = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "checkout", "-q", "main");
  const run = { id: "DEMO-1", title: "[BACKEND] Change", status: "done", prUrl: null, branch: BRANCH, baseSha, commits: [{ sha, subject: "feat(x): change" }], phases: [], rounds: [] };
  const pushed = () => git(remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);
  return { dir, repoRoot, run, pushed };
}

test("a moved workflow file, a lockfile and a symlink hold the automatic push back", async () => {
  const { repoRoot, run, pushed } = await finishedRun(async (repo) => {
    git(repo, "mv", ".github/workflows/ci.yml", "ci-copy.txt");
    await writeFile(path.join(repo, "package-lock.json"), "{}\n");
    await symlink("/etc/hostname", path.join(repo, "host"));
  });
  await assert.rejects(pushAndOpenPr({ repoRoot, run }), (err) => {
    assert.equal(err.code, "sensitive_paths");
    for (const name of [".github/workflows/ci.yml", "package-lock.json", "host (new symlink)"]) assert.ok(err.message.includes(name), name);
    assert.deepEqual(err.files, [{ path: ".github/workflows/ci.yml", reason: "CI" }, { path: "host", reason: "new symlink" }, { path: "package-lock.json", reason: "lockfile" }]);
    assert.equal(err.filesTotal, 3);
    return true;
  });
  assert.deepEqual(pushed(), ["refs/heads/main"]);
});

test("without a base it can check, nothing is pushed, not even with push anyway", async () => {
  const { dir, repoRoot, run, pushed } = await finishedRun((repo) => writeFile(path.join(repo, "a.txt"), "two\n"));
  // A recorded base that is not a commit of the base branch.
  for (const baseSha of ["0".repeat(40), "origin/main", "", run.commits[0].sha]) {
    await assert.rejects(pushAndOpenPr({ repoRoot, run: { ...run, baseSha }, allowed: { sensitive: true } }), (err) => err.code === "base_unverified", baseSha);
  }
  // The remote cannot be reached: an old origin/main in the repo is not good enough.
  git(repoRoot, "remote", "set-url", "origin", path.join(dir, "gone.git"));
  for (const allowSensitive of [false, true]) {
    await assert.rejects(pushAndOpenPr({ repoRoot, run, allowed: { sensitive: allowSensitive } }), (err) => err.code === "base_unverified" && /nothing was pushed/i.test(err.message));
  }
  await assert.rejects(pushAndOpenPr({ repoRoot, run: { ...run, branch: "main" } }), (err) => err.code === "bad_branch");
  assert.deepEqual(pushed(), ["refs/heads/main"]);
});

// A stand in for the GitHub CLI: no open PR, and a new one gets this address.
async function withFakeGh(fn) {
  const bin = await mkdtemp(path.join(tmpdir(), "crewlead-gh-"));
  await writeFile(path.join(bin, "gh"), '#!/bin/sh\nif [ "$2" = "create" ]; then cat > /dev/null; echo "https://github.com/example/repo/pull/7"; fi\n');
  await chmod(path.join(bin, "gh"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = before;
  }
}

test("the commit that was checked is the commit that is pushed and reported", async () => {
  const { repoRoot, run, pushed } = await finishedRun((repo) => writeFile(path.join(repo, "a.txt"), "two\n"));
  const tip = run.commits[0].sha;
  const result = await withFakeGh(() => pushAndOpenPr({ repoRoot, run: { ...run, headSha: tip } }));
  assert.deepEqual(result, { url: "https://github.com/example/repo/pull/7", sha: tip });
  assert.deepEqual(pushed(), [`refs/heads/${BRANCH}`, "refs/heads/main"]);
  assert.equal(git(path.join(repoRoot, "..", "remote.git"), "rev-parse", `refs/heads/${BRANCH}`), tip);
});

test("a branch that moved after the run ended is not pushed", async () => {
  const { repoRoot, run, pushed } = await finishedRun((repo) => writeFile(path.join(repo, "a.txt"), "two\n"));
  const ended = run.commits[0].sha;
  // What a sandbox process could still commit after the last step.
  git(repoRoot, "checkout", "-q", BRANCH);
  await writeFile(path.join(repoRoot, "late.txt"), "never reviewed\n");
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-qm", "late");
  git(repoRoot, "checkout", "-q", "main");
  for (const allowSensitive of [false, true]) {
    await assert.rejects(
      withFakeGh(() => pushAndOpenPr({ repoRoot, run: { ...run, headSha: ended }, allowed: { sensitive: allowSensitive } })),
      (err) => err.code === "branch_moved" && /nothing was pushed/i.test(err.message),
    );
  }
  assert.deepEqual(pushed(), ["refs/heads/main"]);
  git(repoRoot, "branch", "-qD", BRANCH);
  await assert.rejects(pushAndOpenPr({ repoRoot, run }), (err) => err.code === "branch_missing");
});
