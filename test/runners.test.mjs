import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkoutOf, describe, groupRunners, listeningPorts, identify, listRunners, stopRunners } from "../src/server/runners.mts";

const label = (...argv) => describe(argv)?.label ?? null;

test("commands read the way they were typed", () => {
  assert.equal(label("npm run dev"), "npm run dev");
  assert.equal(label("npm exec tsx src/server.ts", "", ""), "npm exec tsx src/server.ts");
  assert.equal(label("node", "/x/node_modules/.bin/next", "dev"), "next dev");
  assert.equal(label("node", "--env-file-if-exists=/x/env", "app/server.mjs"), "node app/server.mjs");
  assert.equal(label("node", "/x/.bin/tsx", "/tmp/a/job.mts"), "tsx job.mts");
  assert.equal(label("/sdk/dart", "--packages=x", "/sdk/flutter_tools.snapshot", "run", "-d", "emulator-5554"), "flutter run");
  assert.equal(describe(["/sdk/qemu-system-x86_64", "-avd", "Medium_Phone"]).detail, "Medium Phone");
});

test("the common ways to start something are all known", () => {
  for (const [want, ...argv] of [
    ["python -m http.server", "python3.12", "-m", "http.server"],
    ["node server.js", "node", "-r", "dotenv/config", "server.js"],
    ["node server.js", "node", "--env-file", ".env", "--max-old-space-size", "4096", "server.js"],
    ["tsx src/a.ts", "node", "--import", "tsx", "/x/.bin/tsx", "src/a.ts"],
    ["bun run dev", "bun", "run", "dev"],
    ["bun run src/index.ts", "bun", "run", "--hot", "src/index.ts"],
    ["bun index.ts", "bun", "index.ts"],
    ["docker compose up", "docker", "compose", "-f", "x.yml", "up"],
    ["cargo run", "cargo", "run"],
    ["go run", "go", "run", "./cmd"],
    ["yarn dev", "node", "/r/.yarn/releases/yarn-4.1.0.cjs", "dev"],
    ["npm run agent", "npm --prefix tools run agent -- X-1"],
    ["next dev", "node", "/home/x/mcp/node_modules/.bin/next", "dev"],
    ["node my-mcp/server.mjs", "node", "my-mcp/server.mjs"],
  ]) assert.equal(label(...argv), want);
});

test("helpers, shells and unknown programs are left out", () => {
  const list = [["npm exec some-mcp-server@latest"], ["npx", "-y", "@modelcontextprotocol/server-x"], ["bash", "-c", "npm start; read _"], ["/opt/chat/chat"], ["node", "--require", "/x/a.cjs"], ["node", "-e", "x"], ["node", "/x/typescript-language-server"], [""]];
  assert.deepEqual(groupRunners(list.map((argv, i) => ({ pid: i + 1, ppid: 0, argv }))), []);
  // What a helper starts belongs to the helper.
  assert.deepEqual(groupRunners([{ pid: 1, ppid: 0, argv: ["npm exec x-mcp"] }, { pid: 2, ppid: 1, argv: ["node", "index.js"] }]), []);
});

test("nothing that could be a secret ever shows", () => {
  for (const argv of [
    ["vite", "--token", "s3cret"], ["npm run dev -- --key s3cret"], ["node", "server.mjs", "s3cret"], ["npx", "wrangler", "--token=s3cret"], ["tsx", "a=s3cret"],
    ["npm exec some-db-cli postgresql://a:s3cret@localhost/db"], ["npx", "some-cli", "s3cret"], ["npx", "--api-key", "s3cret", "tool"], ["npx", "-y", "postgresql://a:s3cret@h/db"],
    ["next", "s3cret"], ["npm run --key s3cret"], ["docker", "compose", "--env", "s3cret", "up"], ["python3", "-m", "flask", "s3cret"], ["node", "--title", "s3cret", "a.js"],
  ]) assert.doesNotMatch(JSON.stringify(describe(argv)), /s3cret/, argv.join(" "));
});

test("one entry per thing started, with all its processes", () => {
  const p = (pid, ppid, ...argv) => ({ pid, ppid, argv, startedAt: "x" });
  const got = groupRunners([
    p(1, 0, "bash"),
    p(2, 1, "npm run dev"),
    p(3, 2, "sh", "-c", "next dev"),
    p(4, 3, "node", "/x/.bin/next", "dev"),
    p(5, 4, "next-server (v16)"),
    p(6, 1, "node", "/x/.bin/tsx", "src/server.ts"),
    p(9, 2, "/sdk/qemu-system-x86_64", "-avd", "Phone"),
    // A pid reused mid read can make a loop.
    p(7, 8, "node", "a.mjs"),
    p(8, 7, "sh"),
  ]);
  assert.deepEqual(got.map((r) => [r.label, r.pids]), [["npm run dev", [2, 3, 4, 5]], ["tsx src/server.ts", [6]], ["Android emulator", [9]], ["node a.mjs", [7]]]);
});

test("only listening ports count", () => {
  const text = "head\n 0: 0100007F:0FA0 00000000:0000 0A 0:0 0:0 0 1000 0 777 1\n 1: 0100007F:1F90 0100007F:0001 01 0:0 0:0 0 1000 0 888 1\n";
  assert.deepEqual([...listeningPorts(text)], [["777", 4000]]);
});

test("folder and branch come from the checkout, also in a worktree", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  await mkdir(path.join(root, "shop/api/src"), { recursive: true });
  await mkdir(path.join(root, "meta"));
  await writeFile(path.join(root, "shop/.git"), "gitdir: ../meta\n");
  await writeFile(path.join(root, "meta/HEAD"), "ref: refs/heads/feat/sort\n");
  assert.deepEqual(await checkoutOf(path.join(root, "shop/api")), { folder: "shop", inside: "api", branch: "feat/sort" });
  await writeFile(path.join(root, "meta/HEAD"), "0123abcd\n");
  assert.equal((await checkoutOf(path.join(root, "shop"))).branch, null);
});

test("a real process of this machine is found", { skip: process.platform !== "linux" }, async () => {
  const { supported, runners } = await listRunners();
  assert.equal(supported, true);
  for (const r of runners) assert.ok(Date.parse(r.startedAt) <= Date.now() + 1000);
});

test("stopping ends the whole runner, leaves others and this process, and never forces", { skip: process.platform !== "linux" }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-stop-"));
  await mkdir(path.join(dir, ".git"));
  await writeFile(path.join(dir, "worker.mjs"), "setInterval(() => {}, 1000);");
  await writeFile(path.join(dir, "parent.mjs"), `import { spawn } from "node:child_process"; const c = spawn(process.execPath, ["worker.mjs"]); console.log(c.pid); setInterval(() => {}, 1000);`);
  await writeFile(path.join(dir, "stubborn.mjs"), `process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000);`);
  // Started through a shell that ends, so they do not count as part of this test's own runner.
  const start = (file) =>
    new Promise((resolve) => {
      const child = spawn("sh", ["-c", `"$0" ${file} & echo $!`, process.execPath], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], detached: true });
      let out = "";
      child.stdout.on("data", (d) => (out += d).split("\n").length > 2 && resolve(out.trim().split("\n")));
    });
  const [parentOut, [stubborn]] = await Promise.all([start("parent.mjs"), start("stubborn.mjs")]);
  const alive = (pid) => {
    try {
      return process.kill(Number(pid), 0);
    } catch {
      return false;
    }
  };
  t.after(() => [...parentOut, stubborn].filter(alive).forEach((pid) => process.kill(Number(pid), "SIGKILL")));
  const mine = (await listRunners()).runners.filter((r) => r.folder === path.basename(dir));
  assert.deepEqual(mine.map((r) => r.label).sort(), ["node parent.mjs", "node stubborn.mjs"]);
  const idOf = (label) => mine.find((r) => r.label === label).id;

  const parent = idOf("node parent.mjs");
  assert.equal((await stopRunners([`${parent}0`]))[`${parent}0`], "gone");
  assert.ok(parentOut.every(alive));

  const out = await stopRunners([parent, idOf("node stubborn.mjs")]);
  assert.deepEqual(Object.values(out), ["stopped", "still_running"]);
  assert.ok(!parentOut.some(alive));
  assert.ok(alive(stubborn));
});

test("agents at work are guarded in every phase of a run, and so is their phone", () => {
  const phone = { pid: 9, ppid: 1, ticks: "9", argv: ["/sdk/qemu-system-x86_64", "-avd", "agent_phone"] };
  const own = { pid: 8, ppid: 1, ticks: "8", argv: ["/sdk/qemu-system-x86_64", "-avd", "Medium_Phone"] };
  const guards = (...procs) => Object.fromEntries(identify(procs, { agentAvd: "agent_phone", self: 7 }).map((r) => [r.id, r.guard]));
  const portal = { pid: 7, ppid: 6, ticks: "7", argv: ["node", "src/server/server.mts"] };
  const npmStart = { pid: 6, ppid: 1, ticks: "6", argv: ["npm start"] };
  assert.deepEqual(guards(phone, own, npmStart, portal), { "9-9": null, "8-8": null, "6-6": "portal" });
  // Only npm is up yet: the run has no pid on record.
  assert.deepEqual(guards(phone, own, { pid: 2, ppid: 1, ticks: "2", argv: ["npm run agent -- X-1 --resume"] }), { "9-9": "agents", "8-8": null, "2-2": "agents" });
  const run = [{ pid: 3, ppid: 1, ticks: "3", argv: ["node", "/x/.bin/tsx", "src/main.mts", "X-1"] }, { pid: 4, ppid: 3, ticks: "4", argv: ["node", "/x/worker.js"] }];
  assert.deepEqual(guards(...run), { "3-3": "agents" });
});
