import assert from "node:assert/strict";
import { test } from "node:test";
import { branchFor, branchRe, checkConfig, extraSandboxKeys, issueIdRe, parseEnv } from "../src/config.mjs";
import { prNumberOf } from "../src/server/review.mjs";

const good = { name: "X", repo: "/tmp/x", baseBranch: "main", issuePrefix: "ABC", github: "me/x" };

test("a complete config passes and gets defaults", () => {
  const c = checkConfig(good);
  assert.equal(c.sandbox.memory, "8g");
  assert.equal(c.services.mongo, false);
});

test("values that would reach a shell or git as options are refused", () => {
  for (const bad of [{ baseBranch: "--upload-pack=x" }, { baseBranch: "a;b" }, { issuePrefix: "a b" }, { github: "x" }, { repo: "relative" }]) {
    assert.throws(() => checkConfig({ ...good, ...bad }), /not valid/);
  }
});

test("env files: comments, quotes and values with =", () => {
  assert.deepEqual(parseEnv('# no\nA=1\nexport B="x y"\nC=a=b\n'), { A: "1", B: "x y", C: "a=b" });
});

test("issue ids and branches follow the configured prefix", () => {
  assert.ok(issueIdRe.test("DEMO-12"));
  for (const id of ["ABC-1", "CHAT-", "DEMO-1; rm", "DEMO-", "../DEMO-1"]) assert.ok(!issueIdRe.test(id));
  assert.ok(branchRe.test(branchFor("DEMO-12")));
});

test("only PRs of the configured repo count", () => {
  assert.equal(prNumberOf("https://github.com/example/bookshop/pull/7"), 7);
  assert.equal(prNumberOf("https://github.com/other/bookshop/pull/7"), null);
  assert.equal(prNumberOf("https://github.com/example/bookshop/pull/7/files"), null);
});

test("a key in the repo's own sandbox env that is not allowed is reported, empty ones too", () => {
  assert.deepEqual(extraSandboxKeys("TOKEN=1\nLINEAR_API_KEY=\n", { TOKEN: "x" }), ["LINEAR_API_KEY"]);
  assert.deepEqual(extraSandboxKeys("", {}), []);
});
