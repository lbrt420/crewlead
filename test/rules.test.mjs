import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LeadEngine } from "../src/chat/engine.mts";
import { ownerRules } from "../src/chat/rules.mts";

async function folders() {
  const base = await mkdtemp(path.join(tmpdir(), "crewlead-rules-"));
  const [home, repo] = [path.join(base, "home"), path.join(base, "repo")];
  await Promise.all([mkdir(home), mkdir(repo)]);
  return { base, home, repo };
}

test("the lead gets the global and the project rules, a linked file once", async () => {
  const { home, repo } = await folders();
  assert.equal(await ownerRules(repo, home), "None.");
  await writeFile(path.join(home, "CLAUDE.md"), "Global rule");
  await writeFile(path.join(repo, "AGENTS.md"), "Project rule");
  await symlink("AGENTS.md", path.join(repo, "CLAUDE.md"));
  const rules = await ownerRules(repo, home);
  assert.ok(rules.indexOf("Global rule") < rules.indexOf("Project rule"));
  assert.equal(rules.split("Project rule").length, 2);
});

test("a link in the repo cannot pull in a file from outside it", async () => {
  const { base, home, repo } = await folders();
  await writeFile(path.join(base, "secret"), "host secret");
  await symlink("../secret", path.join(repo, "CLAUDE.md"));
  assert.equal(await ownerRules(repo, home), "None.");
});

test("a turn hands the rules over in a file, untouched, and cleans it up", async () => {
  const { base, repo } = await folders();
  await writeFile(path.join(repo, "CLAUDE.md"), "Rule with {{PROJECT}} and $& in it");
  const promptFile = path.join(base, "prompt.md");
  await writeFile(promptFile, "Lead for {{PROJECT}}\n{{RULES}}");
  const bin = path.join(base, "bin");
  await mkdir(bin);
  // Stands in for Claude Code: answers with the system prompt it was given.
  await writeFile(
    path.join(bin, "claude"),
    `#!${process.execPath}
const { readFileSync } = require("node:fs");
const file = process.argv[process.argv.indexOf("--append-system-prompt-file") + 1];
process.stdin.resume().on("end", () => console.log(JSON.stringify({ type: "result", result: readFileSync(file, "utf8") })));
`,
  );
  await chmod(path.join(bin, "claude"), 0o755);
  const cacheDir = path.join(base, "cache");
  const engine = new LeadEngine({ port: 1, checkout: async () => repo, model: "m", promptFile, projectName: "Shelf", cacheDir });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  try {
    const said = await engine.claudeTurn({ chat: { id: "c-1", kind: "general", sessionId: "s" }, prompt: "hi", turn: {} });
    assert.match(said, /^Lead for Shelf/);
    assert.ok(said.includes("Rule with {{PROJECT}} and $& in it"));
  } finally {
    process.env.PATH = before;
  }
  assert.deepEqual(await readdir(cacheDir), []);
});

test("unreadable rules fail the turn and leave no token behind", async () => {
  const { base, repo } = await folders();
  await mkdir(path.join(repo, "CLAUDE.md"));
  const promptFile = path.join(base, "prompt.md");
  await writeFile(promptFile, "{{RULES}}");
  const cacheDir = path.join(base, "cache");
  const engine = new LeadEngine({ port: 1, checkout: async () => repo, model: "m", promptFile, projectName: "Shelf", cacheDir });
  await assert.rejects(engine.claudeTurn({ chat: { id: "c-1", kind: "general", sessionId: "s" }, prompt: "hi", turn: {} }), /EISDIR/);
  assert.deepEqual(await readdir(cacheDir), []);
  assert.equal(engine.tokens.size, 0);
});
