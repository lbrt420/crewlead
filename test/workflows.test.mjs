import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { namedSteps, orderProblem, roundsOf } from "../public/workflow-rules.js";
import { runFlow } from "../src/flow.mjs";
import { initialPhases, openOf, stepsToSkip, wasBuilt } from "../src/pipeline.mjs";
import { FULL_FEATURE, WorkflowStore } from "../src/workflows.mjs";

const M = "claude-opus-5-6";
const st = (kind, extra) => ({ kind, model: M, instructions: "", ...(kind === "custom" ? { label: "Docs", instructions: "x" } : {}), ...extra });
const kinds = (...list) => list.map((k) => st(k));
const walk = (result, extra = {}) => `<walkthrough>${JSON.stringify({ checks: [{ step: "s", result, evidence: "e" }], issues: [], ...extra })}</walkthrough>`;

// answers: per step key a list of [stdout, commits], the last one repeats.
async function flow(list, answers = {}, opts = {}) {
  const log = [];
  const end = {};
  const saved = [];
  const tasks = [];
  const turn = {};
  const out = await runFlow({
    steps: namedSteps(kinds(...list)), fixRounds: 2, ...opts,
    act: {
      setRound() {}, setPlan() {}, addRound() {}, addFinding() {}, setOpen: (o) => void saved.push(o),
      finish: (s, status) => void (end[s.key] = status),
      run: async (s, args) => {
        log.push(s.key);
        if (args.ROUND_TASK) tasks.push(args.ROUND_TASK);
        const all = answers[s.key] ?? [[s.kind === "walkthrough" ? walk("pass") : s.kind === "plan" ? "<plan>p</plan>" : "ok", s.kind === "implement" ? 1 : 0]];
        const n = (turn[s.key] = (turn[s.key] ?? 0) + 1);
        const [stdout, commits] = all[Math.min(n, all.length) - 1];
        return { stdout, commits };
      },
    },
  });
  return { ...out, log: log.join(" "), end, tasks, open: saved.at(-1), saved };
}

test("the full feature runs in order and is ready when the walkthrough passes", async () => {
  const r = await flow(["plan", "implement", "review", "walkthrough", "report"]);
  assert.equal(r.log, "plan implement review walkthrough");
  assert.deepEqual([r.ready, r.shippable, r.blocked], [true, true, null]);
});

test("a failed walkthrough repeats only Implement to Walkthrough, with what it found", async () => {
  const r = await flow(["plan", "implement", "review", "walkthrough", "custom"], { walkthrough: [[walk("fail", { issues: ["the button is dead"] }), 0], [walk("pass"), 0]] });
  assert.equal(r.log, "plan implement review walkthrough implement review walkthrough custom");
  assert.match(r.tasks[1], /Fix round 1 of 2[^]*the button is dead/);
  assert.equal(r.ready, true);
});

test("after the last round it goes to a human and later steps are skipped", async () => {
  const r = await flow(["implement", "walkthrough", "custom"], { walkthrough: [[walk("fail"), 0]] }, { fixRounds: 1 });
  assert.equal(r.log, "implement walkthrough implement walkthrough");
  assert.deepEqual([r.ready, r.shippable, r.end.custom], [false, false, "skipped"]);
});

test("without a walkthrough every step runs once and it is never ready by itself", async () => {
  const r = await flow(["implement", "review", "custom", "review"]);
  assert.equal(r.log, "implement review custom review-2");
  assert.deepEqual([r.ready, r.shippable], [false, false]);
});

test("no code in the first round blocks, in a fix round it stops with the code kept", async () => {
  const a = await flow(["implement", "review", "walkthrough"], { implement: [["Which currency?", 0]] });
  assert.deepEqual([a.blocked, a.log], ["Which currency?", "implement"]);
  const b = await flow(["implement", "walkthrough"], { implement: [["ok", 1], ["cannot", 0]], walkthrough: [[walk("fail"), 0]] });
  assert.deepEqual([b.blocked, b.ready, b.log], [null, false, "implement walkthrough implement"]);
  const c = await flow(["implement", "walkthrough"], { implement: [["nothing to do", 0]] }, { continuing: true, builtBefore: true });
  assert.deepEqual([c.blocked, c.ready], [null, true]);
});

test("code changed after the walkthrough, or a step asking for the owner, needs a look", async () => {
  const changed = await flow(["implement", "walkthrough", "custom"], { custom: [["done", 1]] });
  assert.deepEqual([changed.ready, changed.shippable], [false, false]);
  const asks = await flow(["implement", "custom", "walkthrough"], { custom: [["<attention>Pick a price</attention>", 0]] });
  assert.deepEqual([asks.ready, asks.end.custom], [false, "failed"]);
  const walker = await flow(["implement", "walkthrough"], { walkthrough: [[walk("pass"), 1]] });
  assert.deepEqual([walker.ready, walker.shippable], [false, false]);
  // Asked in round 1, settled in round 2.
  const settled = await flow(["implement", "custom", "walkthrough"], { custom: [["<attention>x</attention>", 0], ["fine", 0]], walkthrough: [[walk("fail"), 0], [walk("pass"), 0]] });
  assert.equal(settled.ready, true);
});

test("a step left for a human is not ready, an unreadable walkthrough stops", async () => {
  const human = await flow(["implement", "walkthrough"], { walkthrough: [[walk("human"), 0]] });
  assert.deepEqual([human.ready, human.shippable], [false, true]);
  const broken = await flow(["implement", "walkthrough"], { walkthrough: [["no tag", 0]] });
  assert.deepEqual([broken.ready, broken.log], [false, "implement walkthrough"]);
  const empty = await flow(["implement", "walkthrough"], { walkthrough: [["<walkthrough>{}</walkthrough>", 0]] });
  assert.equal(empty.shippable, false);
  const unnamed = await flow(["implement", "walkthrough"], { walkthrough: [[walk("pass", { checks: [{ step: "a", result: "pass" }, { result: "fail" }] }), 0]] });
  assert.equal(unnamed.ready, false);
});

test("only orders that can work are allowed", () => {
  assert.equal(orderProblem(kinds("custom", "plan", "implement", "custom", "review", "walkthrough", "custom", "report")), null);
  assert.match(orderProblem(kinds("review")), /needs an Implement/);
  assert.match(orderProblem(kinds("implement", "plan")), /Plan/);
  assert.match(orderProblem(kinds("walkthrough", "implement")), /after Implement/);
  assert.match(orderProblem(kinds("implement", "report", "review")), /last/);
  assert.deepEqual(namedSteps(kinds("implement", "review", "review")).map((s) => [s.key, s.agent, s.label]), [["implement", "implementer", "Implement"], ["review", "reviewer", "Review"], ["review-2", "reviewer-2", "Review 2"]]);
  assert.deepEqual([roundsOf(FULL_FEATURE), roundsOf({ fixRounds: 2, steps: kinds("implement") })], [3, 1]);
});

test("workflows are saved, renamed, made default and deleted; bad ones are refused", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-test-"));
  const store = new WorkflowStore(dir);
  assert.equal((await store.find(null)).name, "Full feature");
  const good = { name: " Docs only ", fixRounds: 0, steps: kinds("implement", "custom") };
  const [saved] = await Promise.all([store.save(good), store.save({ ...good, name: "Other" })]);
  assert.equal((await store.read()).workflows.length, 4);
  assert.equal((await store.find("docs ONLY")).id, saved.id);
  await assert.rejects(async () => store.save({ ...good, name: "quick fix" }), /already a workflow/);
  await store.save({ ...saved, name: "Docs" });
  await assert.rejects(store.save({ ...saved, name: "Old copy" }), { code: "workflow_changed" });
  await assert.rejects(store.remove("full-feature"), /default/);
  await store.makeDefault(saved.id);
  await store.remove("full-feature");
  assert.equal((await store.find(null)).name, "Docs");
  await assert.rejects(store.find("full-feature"), /no longer exists/);
  for (const bad of [
    { ...good, name: "" }, { ...good, fixRounds: 9 }, { ...good, steps: [st("implement", { model: "x; rm" })] }, { ...good, steps: kinds("implement", "implement") },
    { ...good, steps: [st("constructor")] }, { ...good, steps: [st("implement"), st("custom", { instructions: " " })] }, { ...good, steps: Array.from({ length: 11 }, () => st("review")) }, null,
  ]) await assert.rejects(async () => store.save(bad), { code: "bad_workflow" });
  await writeFile(path.join(dir, "workflows.json"), "{broken");
  await assert.rejects(store.save({ ...good, name: "New" }), /damaged/);
  assert.equal(await readFile(path.join(dir, "workflows.json"), "utf8"), "{broken");
});

const FULL = ["plan", "implement", "review", "walkthrough", "report"];
const again = { continuing: true, builtBefore: true };

test("only trying it again starts at the walkthrough, and what it finds is still fixed and reviewed", async () => {
  const skip = ["plan", "implement", "review"];
  const good = await flow(FULL, {}, { ...again, skip });
  assert.deepEqual([good.log, good.ready], ["walkthrough", true]);
  const bad = await flow(FULL, { walkthrough: [[walk("fail"), 0], [walk("pass"), 0]] }, { ...again, skip });
  assert.deepEqual([bad.log, bad.ready], ["walkthrough implement review walkthrough", true]);
});

test("new code without the review or the walkthrough never opens a pull request by itself", async () => {
  const noReview = await flow(FULL, {}, { ...again, skip: ["plan", "review"] });
  assert.deepEqual([noReview.log, noReview.ready, noReview.shippable], ["implement walkthrough", false, false]);
  const noWalk = await flow([...FULL.slice(0, 4), "custom"], {}, { ...again, skip: ["plan", "walkthrough"] });
  assert.deepEqual([noWalk.log, noWalk.ready, noWalk.shippable], ["implement review custom", false, false]);
  // Nothing changed, so there is nothing to review.
  const noCode = await flow(FULL, { implement: [["nothing to do", 0]] }, { ...again, skip: ["plan", "review"] });
  assert.equal(noCode.ready, true);
});

test("the steps of a new attempt are checked against its workflow and what is built", () => {
  const w = { fixRounds: 2, steps: kinds("plan", "implement", "review", "custom", "walkthrough", "report") };
  const built = { built: true, plan: "p" };
  assert.deepEqual(stepsToSkip(w, ["walkthrough", " Report ", "Setup"], built), ["plan", "implement", "review", "custom"]);
  assert.deepEqual(stepsToSkip(w, ["docs", "implement"], built), ["plan", "review", "walkthrough", "report"]);
  assert.throws(() => stepsToSkip(w, ["Deploy"], built), /no step "Deploy".*Plan, Implement/);
  assert.throws(() => stepsToSkip(w, ["Setup"], built), /at least one/);
  assert.throws(() => stepsToSkip(w, ["Walkthrough"], { built: false, plan: "p" }), /Implement has to run/);
  // Asked for from the report page, without the lead.
  assert.deepEqual([stepsToSkip(w, null, built), stepsToSkip(w, null, { built: true, plan: null }), stepsToSkip(w, null, { built: false, plan: "p" })], [["plan"], [], []]);
  assert.deepEqual([wasBuilt({ commits: [1], history: [{ status: "done" }] }), wasBuilt({ commits: [1], history: [{ status: "stopped" }] }), wasBuilt({ commits: [], history: [{ status: "done" }] })], [true, false, false]);
  assert.equal(roundsOf(w, ["walkthrough"]), 1);
  assert.deepEqual(initialPhases(w, ["plan"]).map((p) => p.status).slice(0, 3), ["pending", "skipped", "pending"]);
});

test("what an attempt leaves open stays open until the step that settles it runs", async () => {
  const second = await flow(FULL, {}, { ...again, skip: ["plan", "review"] });
  assert.equal(second.open.unreviewed, true);
  const third = await flow(FULL, {}, { ...again, skip: ["plan", "implement", "review"], open: second.open });
  assert.deepEqual([third.log, third.ready], ["walkthrough", false]);
  const fourth = await flow(FULL, {}, { ...again, skip: ["plan", "implement"], open: second.open });
  assert.deepEqual([fourth.ready, fourth.open.unreviewed], [true, false]);
  // Saved before Implement runs, so a stop halfway is not forgotten.
  assert.equal((await flow(FULL)).saved[0].unreviewed, true);

  const list = ["implement", "custom", "walkthrough"];
  const asked = await flow(list, { custom: [["<attention>Is this safe?</attention>", 0]] });
  const skipped = await flow(list, {}, { ...again, skip: ["implement", "custom"], open: asked.open });
  assert.deepEqual([asked.open.attention, skipped.ready], [["custom"], false]);
  assert.equal((await flow(list, {}, { ...again, skip: ["implement"], open: asked.open })).ready, true);
});

test("a run saved by an older version gets a careful guess", () => {
  assert.deepEqual(openOf({ status: "stopped", commits: [1], phases: [{ key: "custom-2", status: "failed" }] }), { unreviewed: true, attention: ["custom-2"] });
  assert.deepEqual(openOf({ status: "done", commits: [1], phases: [] }), { unreviewed: false, attention: [] });
});
