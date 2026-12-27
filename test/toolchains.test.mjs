import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { checkConfig, EGRESS_DEFAULTS, toolDir } from "../src/config.mts";

const read = (...parts) => readFile(path.join(toolDir, ...parts), "utf8");
const good = { name: "X", repo: "/tmp/x", baseBranch: "main", issuePrefix: "ABC", github: "me/x" };

test("the example configs pass the checks", async () => {
  const plain = checkConfig(JSON.parse(await read("example", "config.json")));
  assert.equal(plain.sandbox.image, "crewlead:local");
  const flutter = checkConfig(JSON.parse(await read("example", "config.flutter.json")));
  assert.equal(flutter.sandbox.image, "crewlead-sandbox-flutter:local");
  assert.deepEqual(flutter.sandbox.install, ["flutter pub get"]);
  // The image holds the SDK, so packages are all a Flutter run fetches.
  assert.deepEqual(flutter.sandbox.egress.allow, ["pub.dev"]);
});

test("a toolchain image changes nothing for a project that does not name one", () => {
  const c = checkConfig(good);
  assert.equal(c.sandbox.image, "crewlead:local");
  assert.deepEqual(c.sandbox.egress.allow, EGRESS_DEFAULTS.allow);
  assert.deepEqual(c.sandbox.egress.allow, ["registry.npmjs.org", "pub.dev"]);
});

test("sandbox.image must be an image name, never a docker option", () => {
  for (const image of ["crewlead-sandbox-flutter:local", "ghcr.io/me/sandbox:1.2", "sandbox@sha256:abc"]) {
    assert.equal(checkConfig({ ...good, sandbox: { image } }).sandbox.image, image);
  }
  for (const image of ["--privileged", "-v/:/host", "my image", "a;b", "", 7]) {
    assert.throws(() => checkConfig({ ...good, sandbox: { image } }), /"sandbox.image" must be an image name/, String(image));
  }
});

const PROBE = /^!`(for t in [^`]+)`$/m;
const STEPS_THAT_RUN_CHECKS = ["implement-prompt.md", "review-prompt.md", "custom-prompt.md"];

test("the steps that run checks look up the sandbox's tools, all the same way", async () => {
  const probes = await Promise.all(STEPS_THAT_RUN_CHECKS.map(async (f) => PROBE.exec(await read("prompts", f))?.[1]));
  assert.ok(probes[0], "implement-prompt.md has no probe");
  for (const p of probes) assert.equal(p, probes[0]);
  for (const tool of ["node", "python3", "go", "cargo", "java", "flutter", "dart"]) assert.match(probes[0], new RegExp(` ${tool} `), tool);
});

test("the probe names what is installed and never fails a step", async () => {
  const probe = PROBE.exec(await read("prompts", "implement-prompt.md"))[1];
  // Sandcastle runs it with sh in the sandbox and puts the output in the prompt.
  const here = execFileSync("sh", ["-c", probe], { encoding: "utf8" });
  assert.match(here, /(^| )node /);
  assert.doesNotMatch(here, /not found/);
  // An image with none of the tools: an empty line, and still exit 0.
  assert.equal(execFileSync("/bin/sh", ["-c", probe], { encoding: "utf8", env: { PATH: "/nonexistent" } }), "\n");
});

test("no prompt tells an agent what the image lacks", async () => {
  for (const f of STEPS_THAT_RUN_CHECKS) {
    assert.doesNotMatch(await read("prompts", f), /\b(no|without) (flutter|dart|python|java|go)\b/i, f);
  }
});

test("the Flutter image pins its SDK and hands it to the agent read only", async () => {
  const file = await read("docker", "sandbox-flutter", "Dockerfile");
  assert.match(file, /^ARG FLUTTER_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(file, /^ARG FLUTTER_COMMIT=[0-9a-f]{40}$/m);
  // The build compares the tag's commit with the pinned one.
  assert.match(file, /rev-parse HEAD\)" = "\$\{FLUTTER_COMMIT\}"/);
  assert.match(file, /chmod -R a\+rX,go-w \/opt\/flutter/);
  // The last USER is the agent, not root.
  assert.equal(file.match(/^USER .+$/gm).at(-1), "USER agent");
  assert.match(JSON.parse(await read("package.json")).scripts["image:sandbox-flutter"], /docker\/sandbox-flutter$/);
});
