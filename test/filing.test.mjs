import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { config } from "../src/config.mts";
import { createLinearIssue, trackerFields } from "../src/server/filing.mts";

const TEAM = config.issuePrefix;
const TEMPLATE_DOC = { type: "doc", content: [{ type: "code_block", content: [{ type: "text", text: "[WORKFLOW]\n1. Review" }] }] };
const TRACKER = {
  viewer: { id: "u-me", name: "Sam" },
  templates: [
    { id: "t0", name: "Notes", type: "releaseNote", templateData: "{}" },
    { id: "tx", name: "Agent Template", type: "issue", team: { key: "ZZZ" }, templateData: JSON.stringify({ stateId: "s-triage", priority: 1 }) },
    { id: "t1", name: "Agent Template", type: "issue", team: null, templateData: JSON.stringify({ descriptionData: TEMPLATE_DOC, stateId: "s-backlog", assigneeId: "u-me", projectId: "p-gone", priority: 0 }) },
  ],
  issueLabels: {
    nodes: [
      { id: "l-web", name: "WEB", isGroup: false, team: null },
      { id: "l-bug", name: "Bug", isGroup: false, team: { key: TEAM } },
      { id: "l-small", name: "Small", isGroup: false, team: { key: TEAM } },
      { id: "l-other", name: "Small", isGroup: false, team: { key: "ZZZ" } },
    ],
  },
  teams: {
    nodes: [
      {
        id: "team-1",
        activeCycle: { id: "c-3", number: 3, name: null, endsAt: "2030-01-14T00:00:00.000Z" },
        states: { nodes: [{ id: "s-triage", name: "Triage" }, { id: "s-backlog", name: "Backlog" }] },
        projects: { nodes: [{ id: "p-2", name: "Release 2", state: "started" }, { id: "p-1", name: "Release 1", state: "completed" }] },
      },
    ],
  },
};

let calls;
let stored;
let failOn;
let already;
const realFetch = globalThis.fetch;
const realIssues = { ...config.issues };
const realKey = process.env.LINEAR_API_KEY;

beforeEach(() => {
  calls = [];
  stored = null;
  failOn = null;
  already = false;
  process.env.LINEAR_API_KEY = "test-key";
  Object.assign(config.issues, { template: "agent template", status: null, assignee: null, cycle: "current", labels: { type: ["Bug", "Feature"], size: ["Small", "Large"] } });
  globalThis.fetch = async (url, { body }) => {
    const { query, variables } = JSON.parse(body);
    const answer = (data) => ({ ok: true, status: 200, json: async () => ({ data }) });
    const name = /issueCreate|issueRelationCreate|commentCreate|viewer|inverseRelations|issueRelation\(|comment\(/.exec(query)?.[0] ?? "lookup";
    calls.push({ name, variables });
    if (name === failOn) return { ok: true, status: 200, json: async () => ({ errors: [{ message: "no" }] }) };
    if (name === "viewer") return answer(TRACKER);
    if (name === "issueCreate") {
      stored = variables.input;
      return answer({ issueCreate: { issue: { identifier: `${TEAM}-7`, url: "https://tracker/7" } } });
    }
    if (name === "issueRelation(" || name === "comment(") return answer({ [name.slice(0, -1)]: already ? { id: variables.id } : null });
    if (name === "lookup") return answer({ issue: variables.id === `${TEAM}-99` ? null : { id: `uuid-${variables.id}`, identifier: `${TEAM}-7`, url: "https://tracker/7" } });
    if (name === "inverseRelations") {
      const sent = (kind) => (kind === failOn && !already ? [] : calls.filter((c) => c.name === kind).map((c) => c.variables.input));
      return answer({
        issue: {
          priority: stored.priority ?? 0,
          priorityLabel: "High",
          description: stored.description,
          state: { id: stored.stateId, name: "Backlog" },
          assignee: { id: stored.assigneeId, name: "Sam" },
          project: stored.projectId ? { id: stored.projectId, name: "Release 2" } : null,
          cycle: stored.cycleId ? { id: stored.cycleId, number: 3, name: null } : null,
          labels: { nodes: stored.labelIds.map((id) => ({ name: TRACKER.issueLabels.nodes.find((l) => l.id === id).name })) },
          relations: { nodes: sent("issueRelationCreate").filter((r) => r.issueId === stored.id) },
          inverseRelations: { nodes: sent("issueRelationCreate").filter((r) => r.relatedIssueId === stored.id) },
          comments: { nodes: sent("commentCreate") },
        },
      });
    }
    return answer({ [name]: { success: true } });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(config.issues, realIssues);
  if (realKey === undefined) delete process.env.LINEAR_API_KEY;
  else process.env.LINEAR_API_KEY = realKey;
});

const ISSUE = { id: "key-1", title: "[WEB] Sort the shelf", description: "s\n\nb", scope: "web", priority: "high", labels: ["Bug", "Small"], project: "Release 2", links: { related: [`${TEAM}-5`], blockedBy: [`${TEAM}-4`], blocks: [] } };

test("the lead sees open projects and what every issue gets", async () => {
  assert.deepEqual(await trackerFields(), {
    priorities: ["urgent", "high", "medium", "low"],
    labels: { type: ["Bug", "Feature"], size: ["Small", "Large"] },
    projects: [{ name: "Release 2", state: "started" }],
    status: "Backlog",
    assignee: "Sam",
    cycle: "Cycle 3, ends 2030-01-14",
    project: null,
  });
});

test("an issue is filed with every field, linked, commented and read back", async () => {
  const filed = await createLinearIssue(ISSUE, "Branch feat/{{id}}-{{SLUG}}\n");
  assert.deepEqual(stored, {
    id: "key-1",
    teamId: "team-1",
    title: "[WEB] Sort the shelf",
    description: "s\n\nb\n\n```\n[WORKFLOW]\n1. Review\n```",
    labelIds: ["l-web", "l-bug", "l-small"],
    stateId: "s-backlog",
    assigneeId: "u-me",
    cycleId: "c-3",
    projectId: "p-2",
    priority: 2,
  });
  const links = calls.filter((c) => c.name === "issueRelationCreate").map((c) => c.variables.input);
  assert.deepEqual(links.map(({ type, issueId, relatedIssueId }) => [type, issueId, relatedIssueId]), [
    ["related", "key-1", `uuid-${TEAM}-5`],
    ["blocks", `uuid-${TEAM}-4`, "key-1"],
  ]);
  const [comment] = calls.filter((c) => c.name === "commentCreate").map((c) => c.variables.input);
  assert.deepEqual([comment.issueId, comment.body], ["key-1", `Branch feat/${TEAM.toLowerCase()}-7-sort-the-shelf`]);
  assert.deepEqual(filed, { id: `${TEAM}-7`, url: "https://tracker/7", filedAs: "Backlog · High priority · Sam · Release 2 · Cycle 3 · labels WEB, Bug, Small · 2 linked · comment posted" });

  // A second try sends the same ids, so the tracker makes nothing twice.
  const before = calls.filter((c) => /Create/.test(c.name)).map((c) => c.variables.input.id);
  calls = [];
  await createLinearIssue(ISSUE, "Branch feat/{{id}}-{{SLUG}}\n");
  assert.deepEqual(calls.filter((c) => /Create/.test(c.name)).map((c) => c.variables.input.id), before);
});

test("what could not be set is named, and the issue still counts as filed", async () => {
  failOn = "commentCreate";
  const filed = await createLinearIssue({ ...ISSUE, labels: ["Bug", "Huge"], project: "Release 1", links: { related: [`${TEAM}-99`], blockedBy: [], blocks: [] } }, "hello");
  assert.equal(filed.id, `${TEAM}-7`);
  assert.deepEqual(filed.missing, ["label Huge", "project Release 1", `link to ${TEAM}-99`, "the comment"]);
  assert.match(filed.filedAs, /no project · Cycle 3 · labels WEB, Bug · 0 linked$/);
});

test("a retry the tracker refuses as a duplicate is not a gap", async () => {
  failOn = "commentCreate";
  already = true;
  assert.ok(!(await createLinearIssue(ISSUE, "hello")).missing?.includes("the comment"));
});

test("without settings an issue is filed as before, plus the read back", async () => {
  Object.assign(config.issues, { template: null, cycle: null, labels: {} });
  const filed = await createLinearIssue({ id: "key-2", title: "[WEB] Sort", description: "d", scope: "web" }, "");
  assert.deepEqual(stored, { id: "key-2", teamId: "team-1", title: "[WEB] Sort", description: "d", labelIds: ["l-web"] });
  assert.equal(filed.missing, undefined);
});

test("a template the tracker does not have stops the filing before anything is made", async () => {
  config.issues.template = "Nope";
  await assert.rejects(createLinearIssue(ISSUE, ""), /no issue template named "Nope"/);
  assert.equal(stored, null);
});
