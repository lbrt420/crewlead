import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { toolDir } from "../src/config.mts";
import { isPrProblem, parseRunRecord } from "../src/lib/guards.mts";
import { demoChanges } from "../src/server/demo-changes.mts";
import { demoClock, NEWEST_AGE_MS, newestDate, shiftDates } from "../src/server/demo-clock.mts";

const demoDir = path.join(toolDir, "demo");
const runFile = (id) => readFile(path.join(demoDir, "runs", `${id}.json`), "utf8");

test("a run file with or without the held back file list is a run", async () => {
  const sentence = { code: "sensitive_paths", message: "The branch changes files that run in CI: package.json. Read the diff first." };
  // From before the list was kept.
  assert.ok(isPrProblem(sentence));
  assert.ok(isPrProblem({ ...sentence, files: [], filesTotal: 0 }));
  assert.ok(isPrProblem({ ...sentence, files: [{ path: "package.json", reason: "packages" }, { path: "odd", reason: null }, { path: "bare" }], filesTotal: 3 }));
  for (const files of ["package.json", ["package.json"], [{ reason: "packages" }], [{ path: 1, reason: "packages" }], [{ path: "a", reason: 2 }]]) assert.ok(!isPrProblem({ ...sentence, files }), JSON.stringify(files));
  assert.ok(!isPrProblem({ ...sentence, files: [], filesTotal: "2" }));

  const run = JSON.parse(await runFile("DEMO-10"));
  assert.deepEqual(parseRunRecord(JSON.stringify(run))?.prError?.files, [{ path: "CLAUDE.md", reason: "agent instructions" }, { path: "package-lock.json", reason: "lockfile" }]);
  const old = parseRunRecord(JSON.stringify({ ...run, prError: sentence }));
  assert.deepEqual(old?.prError, sentence);
  assert.equal(parseRunRecord(JSON.stringify({ ...run, prError: { ...sentence, files: [{ path: 7 }] } })), null);
});

test("every sample run of the demo is a run the server reads", async () => {
  const names = (await readdir(path.join(demoDir, "runs"))).filter((f) => f.endsWith(".json"));
  assert.ok(names.includes("DEMO-10.json"));
  for (const name of names) assert.ok(parseRunRecord(await readFile(path.join(demoDir, "runs", name), "utf8")), name);
});

test("the demo run that was held back has lines for both of its flagged files", async () => {
  const run = parseRunRecord(await runFile("DEMO-10"));
  assert.equal(run.status, "done");
  assert.equal(run.prError.code, "sensitive_paths");
  for (const { path: file } of run.prError.files) {
    const listed = run.files.find((f) => f.path === file);
    const { patch } = await demoChanges(run, file, Date.now());
    const lines = patch.split("\n").slice(1);
    // The row shows the counts of the run file: the lines must add up to them.
    assert.deepEqual([lines.filter((l) => l[0] === "+").length, lines.filter((l) => l[0] === "-").length], [listed.added, listed.removed], file);
  }
});

test("dates move by one offset, at any depth, and nothing else changes", () => {
  const sample = {
    startedAt: "2026-01-15T09:00:00.000Z",
    finishedAt: null,
    round: 2,
    title: "Not a date: 2026-01-15",
    phases: [{ startedAt: "2026-01-15T09:02:00Z", summary: "Started at 2026-01-15T09:02:30.500Z, took 3 tries" }],
  };
  const frozen = JSON.stringify(sample);
  const moved = shiftDates(sample, 60 * 60_000);
  assert.deepEqual(moved, {
    startedAt: "2026-01-15T10:00:00.000Z",
    finishedAt: null,
    round: 2,
    title: "Not a date: 2026-01-15",
    phases: [{ startedAt: "2026-01-15T10:02:00.000Z", summary: "Started at 2026-01-15T10:02:30.500Z, took 3 tries" }],
  });
  assert.equal(JSON.stringify(sample), frozen);
  assert.equal(shiftDates("12:00 GET /api/books\n2026-01-15T09:00:00.000Z done", -1000), "12:00 GET /api/books\n2026-01-15T08:59:59.000Z done");
  assert.equal(newestDate(['{"at": "2026-01-15T09:22:00.000Z"}', "2026-01-15T07:00:00.000Z and 2026-01-15T09:21:59.999Z", "no date"]), Date.parse("2026-01-15T09:22:00.000Z"));
  assert.equal(newestDate(["nothing", ""]), null);
});

test("a fresh demo shows its newest sample date as a few minutes old", async () => {
  const now = Date.parse("2031-06-01T12:00:00.000Z");
  const shift = demoClock(demoDir, now);
  const names = (await readdir(path.join(demoDir, "runs"))).filter((f) => f.endsWith(".json"));
  const runs = await Promise.all(names.map(async (f) => JSON.parse(await readFile(path.join(demoDir, "runs", f), "utf8"))));
  const events = (await readFile(path.join(demoDir, "events", "DEMO-12.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const issues = JSON.parse(await readFile(path.join(demoDir, "issues.json"), "utf8"));
  const served = shift({ runs, events, issues });

  assert.equal(newestDate([JSON.stringify(served)]), now - NEWEST_AGE_MS);
  // The gaps between dates are kept, so durations and the order of runs hold.
  for (const [i, run] of runs.entries()) {
    const after = served.runs[i];
    assert.equal(Date.parse(after.startedAt) - Date.parse(served.runs[0].startedAt), Date.parse(run.startedAt) - Date.parse(runs[0].startedAt), run.id);
    // Dates move; nothing else may. The check's result carries one date of its own.
    const still = (r) => ({ ...r, startedAt: null, finishedAt: null, phases: null, check: r.check ? { ...r.check, at: null } : r.check });
    assert.deepEqual(still(after), still(run), run.id);
  }
  // The files themselves keep their dates.
  assert.ok((await runFile("DEMO-12")).includes("2026-01-15T09:00:00.000Z"));
  // A folder without dates is served as it is.
  assert.deepEqual(demoClock(path.join(toolDir, "public", "icons"), now)({ at: "2026-01-15T09:00:00.000Z" }), { at: "2026-01-15T09:00:00.000Z" });
});
