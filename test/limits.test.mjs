// Deadlines and disk decisions, with a clock the test moves by hand.

import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMIT_DEFAULTS, checkConfig, limitProblems } from "../src/config.mts";
import { LimitError, createRunLimits, diskVerdict, folderBytes, freeSpaceProblem, gigabytes, sandboxLayerBytes, startDiskWatch } from "../src/lib/limits.mts";

function fakeTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map();
  return {
    set(fn, ms) {
      const id = next++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clear(id) {
      pending.delete(id);
    },
    async advance(ms) {
      now += ms;
      for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && pending.delete(id)) t.fn();
      }
      // Lets async callbacks (the disk watch) finish their look.
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    },
    count: () => pending.size,
  };
}

const MIN = 60_000;
const limitsWith = (timers, extra = {}) => {
  const hard = [];
  const limits = createRunLimits({ runMs: 240 * MIN, stepMs: 60 * MIN, graceMs: 5 * MIN, onHardStop: (e) => hard.push(e), timers, ...extra });
  return { limits, hard };
};

test("a step inside its time is left alone and its clock is cleared", async () => {
  const timers = fakeTimers();
  const { limits, hard } = limitsWith(timers);
  const step = limits.step("Implement");
  await timers.advance(59 * MIN);
  step.end();
  await timers.advance(30 * MIN);
  assert.equal(step.signal.aborted, false);
  assert.equal(limits.tripped(), null);
  assert.doesNotThrow(() => limits.check());
  assert.deepEqual(hard, []);
});

test("a step over its time is aborted with a reason that names the step and the key", async () => {
  const timers = fakeTimers();
  const { limits } = limitsWith(timers);
  const step = limits.step("Implement");
  await timers.advance(60 * MIN);
  assert.equal(step.signal.aborted, true);
  assert.ok(step.signal.reason instanceof LimitError);
  assert.equal(step.signal.reason.code, "step_deadline");
  assert.match(step.signal.reason.message, /"Implement".*60 minutes.*sandbox\.stepMinutes/);
  assert.throws(() => limits.check(), LimitError);
});

test("each step gets a fresh clock", async () => {
  const timers = fakeTimers();
  const { limits } = limitsWith(timers);
  const first = limits.step("Plan");
  await timers.advance(50 * MIN);
  first.end();
  const second = limits.step("Implement");
  await timers.advance(50 * MIN);
  assert.equal(second.signal.aborted, false);
  await timers.advance(10 * MIN);
  assert.equal(second.signal.reason.code, "step_deadline");
});

test("the run's own time ends the step that is running", async () => {
  const timers = fakeTimers();
  const { limits } = limitsWith(timers, { runMs: 90 * MIN });
  limits.step("Plan").end();
  await timers.advance(45 * MIN);
  const step = limits.step("Implement");
  await timers.advance(45 * MIN);
  assert.equal(step.signal.reason.code, "run_deadline");
  assert.match(limits.tripped().message, /90 minutes.*sandbox\.runMinutes/);
});

test("a limit passed between steps stops the next step at once", async () => {
  const timers = fakeTimers();
  const { limits } = limitsWith(timers, { runMs: 10 * MIN });
  await timers.advance(10 * MIN);
  assert.throws(() => limits.check(), /time limit/);
  assert.equal(limits.step("Review").signal.aborted, true);
});

test("the first reason wins", async () => {
  const timers = fakeTimers();
  const { limits } = limitsWith(timers);
  limits.trip(new LimitError("disk", "disk full"));
  limits.trip(new LimitError("run_deadline", "late"));
  assert.equal(limits.tripped().code, "disk");
});

test("a run still there after the grace time is ended the hard way, once", async () => {
  const timers = fakeTimers();
  const { limits, hard } = limitsWith(timers);
  limits.trip(new LimitError("disk", "disk full"));
  await timers.advance(4 * MIN);
  assert.deepEqual(hard, []);
  await timers.advance(1 * MIN);
  assert.equal(hard.length, 1);
  assert.equal(hard[0].code, "disk");
});

test("a run that cleaned up in time is never ended the hard way", async () => {
  const timers = fakeTimers();
  const { limits, hard } = limitsWith(timers);
  limits.step("Implement");
  limits.trip(new LimitError("disk", "disk full"));
  limits.finish();
  assert.equal(timers.count(), 0);
  await timers.advance(600 * MIN);
  assert.deepEqual(hard, []);
});

test("disk: over the limit, the reason has the numbers and the key", () => {
  const limits = { limitBytes: gigabytes(20), floorBytes: gigabytes(10) };
  assert.equal(diskVerdict({ hostBytes: gigabytes(12), layerBytes: gigabytes(7), freeBytes: gigabytes(100) }, limits), null);
  const over = diskVerdict({ hostBytes: gigabytes(12), layerBytes: gigabytes(9), freeBytes: gigabytes(100) }, limits);
  assert.equal(over.code, "disk");
  assert.match(over.message, /21\.0 GB.*20\.0 GB.*sandbox\.diskGb.*12\.0 GB.*9\.0 GB/);
});

test("disk: a part that could not be measured never ends a run", () => {
  const limits = { limitBytes: gigabytes(20), floorBytes: gigabytes(10) };
  assert.equal(diskVerdict({ hostBytes: null, layerBytes: null, freeBytes: null }, limits), null);
  assert.equal(diskVerdict({ hostBytes: null, layerBytes: gigabytes(19), freeBytes: null }, limits), null);
});

test("disk: too little free space stops the run, and keeps one from starting", () => {
  const limits = { limitBytes: gigabytes(20), floorBytes: gigabytes(10) };
  const low = diskVerdict({ hostBytes: 0, layerBytes: 0, freeBytes: gigabytes(9.5) }, limits);
  assert.equal(low.code, "disk_free");
  assert.match(low.message, /9\.5 GB.*10\.0 GB.*sandbox\.minFreeGb/);
  assert.equal(freeSpaceProblem({ freeBytes: gigabytes(10), floorBytes: gigabytes(10), where: "the data folder" }), null);
  assert.equal(freeSpaceProblem({ freeBytes: null, floorBytes: gigabytes(10), where: "the data folder" }), null);
  assert.match(freeSpaceProblem({ freeBytes: gigabytes(3), floorBytes: gigabytes(10), where: "the data folder" }), /3\.0 GB.*the data folder.*10\.0 GB/);
});

test("the disk watch trips once, and survives a look that failed", async () => {
  const timers = fakeTimers();
  const samples = [
    () => { throw new Error("docker is busy"); },
    () => ({ hostBytes: gigabytes(1), layerBytes: 0, freeBytes: gigabytes(50) }),
    () => ({ hostBytes: gigabytes(30), layerBytes: 0, freeBytes: gigabytes(50) }),
    () => ({ hostBytes: gigabytes(40), layerBytes: 0, freeBytes: gigabytes(50) }),
  ];
  const over = [];
  const logged = [];
  let looks = 0;
  startDiskWatch({
    everyMs: 60_000,
    limitBytes: gigabytes(20),
    floorBytes: 0,
    measure: async () => samples[looks++](),
    onOver: (e) => over.push(e),
    log: (l) => logged.push(l),
    timers,
  });
  await timers.advance(60_000);
  assert.match(logged[0], /disk check failed: docker is busy/);
  await timers.advance(60_000);
  assert.deepEqual(over, []);
  await timers.advance(60_000);
  assert.equal(over.length, 1);
  await timers.advance(600_000);
  assert.equal(looks, 3);
  assert.equal(over.length, 1);
});

test("a stopped disk watch looks no more", async () => {
  const timers = fakeTimers();
  let looks = 0;
  const watch = startDiskWatch({ everyMs: 1000, limitBytes: 1, floorBytes: 0, measure: async () => (looks++, { hostBytes: 0, layerBytes: 0, freeBytes: 0 }), onOver: () => {}, timers });
  await timers.advance(1000);
  watch.stop();
  await timers.advance(10_000);
  assert.equal(looks, 1);
});

test("folder sizes: missing folders count as nothing, a partial du still counts, a timeout is unknown", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const dir = args.at(-1);
    if (dir === "/gone") throw Object.assign(new Error("exit 1"), { stdout: "", stderr: "du: cannot access '/gone': No such file or directory" });
    if (dir === "/partial") throw Object.assign(new Error("exit 1"), { stdout: "2048\t/partial\n", stderr: "du: cannot read directory" });
    if (dir === "/slow") throw Object.assign(new Error("timeout"), { killed: true, stdout: "" });
    return "1024\t/a\n";
  };
  assert.equal(await folderBytes(["/a", "/gone", "/partial"], run), (1024 + 2048) * 1024);
  assert.equal(await folderBytes(["/a", "/slow"], run), null);
  assert.deepEqual(calls[0], ["du", "-skx", "--", "/a"]);
});

test("the sandbox's own layer is found by the run's labels", async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args);
    if (args[0] === "ps") return "abc123def456\n";
    return "31465472\n";
  };
  assert.equal(await sandboxLayerBytes(["label=crewlead.run=ABC-1", "label=crewlead.role=sandbox"], run), 31465472);
  assert.deepEqual(calls[0], ["ps", "--quiet", "--filter", "label=crewlead.run=ABC-1", "--filter", "label=crewlead.role=sandbox"]);
  assert.deepEqual(calls[1], ["inspect", "--size", "--format", "{{.SizeRw}}", "abc123def456"]);
  assert.equal(await sandboxLayerBytes(["label=x"], async () => ""), null);
  assert.equal(await sandboxLayerBytes(["label=x"], async () => { throw new Error("no docker"); }), null);
});

test("config: limits have defaults and bad values are refused", () => {
  const base = { name: "p", repo: "/tmp/p", baseBranch: "main", issuePrefix: "ABC", github: "me/p" };
  const made = checkConfig(base);
  for (const [key, value] of Object.entries(LIMIT_DEFAULTS)) assert.equal(made.sandbox[key], value);
  assert.equal(made.sandbox.cleanupDays, 0);
  assert.equal(checkConfig({ ...base, sandbox: { runMinutes: 30 } }).sandbox.runMinutes, 30);
  assert.deepEqual(limitProblems({ stepMinutes: 30, diskGb: 5 }), []);
  assert.throws(() => checkConfig({ ...base, sandbox: { stepMinutes: 0 } }), /sandbox\.stepMinutes/);
  assert.throws(() => checkConfig({ ...base, sandbox: { diskGb: "20" } }), /sandbox\.diskGb/);
  assert.throws(() => checkConfig({ ...base, sandbox: { cleanupDays: -1 } }), /sandbox\.cleanupDays/);
  assert.throws(() => checkConfig({ ...base, phone: { buildAllow: ["*"] } }), /phone\.buildAllow/);
  assert.doesNotThrow(() => checkConfig({ ...base, phone: { package: "com.example.app", buildAllow: ["pub.dev", "*.example.com"] } }));
});
