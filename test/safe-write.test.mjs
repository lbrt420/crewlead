// Reading out of a folder an agent can change, with real files. Linux only.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readFromAgentDir } from "../src/lib/safe-write.mts";

const PATTERN = /^[\w.-]+\.(html|png)$/i;
const read = (dir, maxBytes = 1000) => readFromAgentDir(dir, { pattern: PATTERN, maxBytes, first: "index.html" });

async function worktree() {
  const root = await mkdtemp(path.join(tmpdir(), "crewlead-read-test-"));
  const secrets = path.join(root, "secrets");
  await mkdir(secrets);
  await writeFile(path.join(secrets, "index.html"), "the owner's file");
  await writeFile(path.join(secrets, "key.png"), "the owner's key");
  const tree = path.join(root, "worktree");
  await mkdir(tree);
  return { secrets, tree, dir: path.join(tree, ".agent-report") };
}

test("a report is its plain files only, the page first, within the size cap", async () => {
  const { dir } = await worktree();
  await mkdir(dir);
  await writeFile(path.join(dir, "a-shot.png"), "a".repeat(500));
  await writeFile(path.join(dir, "b-shot.png"), "b".repeat(500));
  await writeFile(path.join(dir, "c-shot.png"), "c".repeat(100));
  await writeFile(path.join(dir, "index.html"), "<p>page</p>");
  await writeFile(path.join(dir, "notes.txt"), "not a report file");
  await mkdir(path.join(dir, "folder.png"));
  const files = await read(dir);
  // The second picture no longer fits; a smaller one after it still does.
  assert.deepEqual(files.map((f) => f.name), ["index.html", "a-shot.png", "c-shot.png"]);
  assert.equal(files[0].data.toString(), "<p>page</p>");
  assert.equal(files[1].data.length, 500);
  assert.deepEqual(await read(dir, 5), []);
});

test("links in a report folder are never followed, and the folder itself must be a real one", async () => {
  const { secrets, tree, dir } = await worktree();
  assert.equal(await read(dir), null);
  await mkdir(dir);
  await symlink(path.join(secrets, "index.html"), path.join(dir, "index.html"));
  await symlink(path.join(secrets, "key.png"), path.join(dir, "key.png"));
  await writeFile(path.join(dir, "real.png"), "mine");
  const files = await read(dir);
  assert.deepEqual(files.map((f) => [f.name, f.data.toString()]), [["real.png", "mine"]]);

  // The whole folder swapped for a link to a folder of this computer.
  const swapped = path.join(tree, ".swapped-report");
  await symlink(secrets, swapped);
  assert.equal(await read(swapped), null);
  await writeFile(path.join(tree, ".file-report"), "a file");
  assert.equal(await read(path.join(tree, ".file-report")), null);
});

test("a pipe where the page should be is skipped, and does not hang the run", async () => {
  const { dir } = await worktree();
  await mkdir(dir);
  execFileSync("mkfifo", [path.join(dir, "index.html")]);
  await writeFile(path.join(dir, "shot.png"), "png");
  const files = await Promise.race([read(dir), new Promise((r) => setTimeout(() => r("hung"), 5000).unref())]);
  assert.notEqual(files, "hung");
  assert.deepEqual(files.map((f) => f.name), ["shot.png"]);
});
