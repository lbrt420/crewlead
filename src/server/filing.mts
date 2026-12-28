// Filing an issue from a chat: every field the owner's settings ask for is set
// here, and the issue is read back afterwards. The lead only names choices
// (priority, labels, project, links); ids and the tracker key stay on the host.

import { config, configText } from "../config.mts";
import { asList, dig, errorText, isNumber, isRecord, isString } from "../lib/guards.mts";
import { derivedId, docToMarkdown, fillComment, PRIORITIES } from "../lib/issue-text.mts";
import type { FiledIssue, IssueToFile } from "../chat/service.mts";
import type { IssueLinks, TrackerFields } from "../types.mts";
import { LaunchError, linear, linearError, TEAM_KEY } from "./launcher.mts";

/** Text posted as the first comment of every filed issue, if the file exists. */
export const COMMENT_FILE = "issue-comment.md";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Named {
  id: string;
  name: string;
}

interface Tracker {
  teamId: string;
  viewer: Named | null;
  cycle: (Named & { endsAt: string | null }) | null;
  states: Named[];
  projects: (Named & { state: string | null })[];
  labels: Named[];
  template: { text: string; stateId: string | null; assigneeId: string | null; projectId: string | null; priority: number } | null;
}

const named = (v: unknown): Named | null => {
  const id = dig(v, "id");
  const name = dig(v, "name");
  return isString(id) && isString(name) ? { id, name } : null;
};
const textOrNull = (v: unknown): string | null => (isString(v) ? v : null);
const present = <T,>(v: T | null): v is T => v !== null;

function readTemplate(nodes: unknown[]): Tracker["template"] {
  const wanted = config.issues.template;
  if (!wanted) return null;
  const matches = nodes.filter((t) => dig(t, "type") === "issue" && isString(dig(t, "name")) && same(String(dig(t, "name")), wanted));
  // Another team may have a template of the same name: this team's, or the workspace's.
  const found = matches.find((t) => dig(t, "team", "key") === TEAM_KEY) ?? matches.find((t) => dig(t, "team") == null);
  if (!found) throw new LaunchError(502, "no_template", `The tracker has no issue template named "${wanted}"`);
  const raw = dig(found, "templateData");
  let data: unknown = raw;
  if (isString(raw)) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }
  const markdown = dig(data, "description");
  const priority = dig(data, "priority");
  return {
    text: isString(markdown) && markdown.trim() ? markdown.trim() : docToMarkdown(dig(data, "descriptionData")),
    stateId: textOrNull(dig(data, "stateId")),
    assigneeId: textOrNull(dig(data, "assigneeId")),
    projectId: textOrNull(dig(data, "projectId")),
    priority: isNumber(priority) ? priority : 0,
  };
}

let cached: { at: number; value: Promise<Tracker> } | null = null;

// The lead asks for the fields and files a moment later: one read serves both.
function tracker(maxAgeMs = 60_000): Promise<Tracker> {
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.value;
  const value = loadTracker();
  cached = { at: Date.now(), value };
  value.catch(() => {
    if (cached?.value === value) cached = null;
  });
  return value;
}

async function loadTracker(): Promise<Tracker> {
  // The tracker caps how much one query may ask for: one team, no more.
  const data = await linear(
    `query($team: String!) {
      viewer { id name }
      templates { id name type templateData team { key } }
      issueLabels(first: 250) { nodes { id name isGroup team { key } } }
      teams(first: 1, filter: { key: { eq: $team } }) { nodes {
        id
        activeCycle { id number name endsAt }
        states { nodes { id name } }
        projects(first: 100) { nodes { id name state } }
      } }
    }`,
    { team: TEAM_KEY },
  );
  const team = asList(dig(data, "teams", "nodes"))[0];
  const teamId = dig(team, "id");
  if (!isString(teamId)) throw new LaunchError(502, "linear_team", `Linear has no team ${TEAM_KEY}`);
  const cycle = dig(team, "activeCycle");
  const cycleId = dig(cycle, "id");
  return {
    teamId,
    viewer: named(dig(data, "viewer")),
    cycle: isString(cycleId) ? { id: cycleId, name: textOrNull(dig(cycle, "name")) ?? `Cycle ${String(dig(cycle, "number"))}`, endsAt: textOrNull(dig(cycle, "endsAt")) } : null,
    states: asList(dig(team, "states", "nodes")).map(named).filter(present),
    projects: asList(dig(team, "projects", "nodes"))
      .map((p) => {
        const n = named(p);
        return n ? { ...n, state: textOrNull(dig(p, "state")) } : null;
      })
      .filter(present)
      // A finished or dropped project takes no new work.
      .filter((p) => p.state !== "completed" && p.state !== "canceled"),
    labels: asList(dig(data, "issueLabels", "nodes"))
      // A label of another team cannot go on this team's issue.
      .filter((l) => !dig(l, "isGroup") && (dig(l, "team") == null || dig(l, "team", "key") === TEAM_KEY))
      .map(named)
      .filter(present),
    template: readTemplate(asList(dig(data, "templates"))),
  };
}

// What an issue gets without the lead choosing it.
function defaults(t: Tracker) {
  const byName = config.issues.status ? t.states.find((s) => same(s.name, config.issues.status ?? "")) : null;
  if (config.issues.status && !byName) throw new LaunchError(502, "no_status", `The tracker has no status named "${config.issues.status}"`);
  const state = byName ?? t.states.find((s) => s.id === t.template?.stateId) ?? null;
  const assigneeId = config.issues.assignee === "me" ? (t.viewer?.id ?? null) : (t.template?.assigneeId ?? null);
  return {
    state,
    assigneeId,
    assignee: assigneeId && assigneeId === t.viewer?.id ? t.viewer.name : assigneeId ? "set by the template" : null,
    cycle: config.issues.cycle === "current" ? t.cycle : null,
    project: t.projects.find((p) => p.id === t.template?.projectId) ?? null,
  };
}

/** What the lead may pick from, and what every issue gets anyway. */
export async function trackerFields(): Promise<TrackerFields> {
  const t = await tracker();
  const d = defaults(t);
  return {
    priorities: PRIORITIES,
    labels: config.issues.labels,
    projects: t.projects.map(({ name, state }) => ({ name, state })),
    status: d.state?.name ?? null,
    assignee: d.assignee,
    cycle: d.cycle ? `${d.cycle.name}${d.cycle.endsAt ? `, ends ${d.cycle.endsAt.slice(0, 10)}` : ""}` : null,
    project: d.project?.name ?? null,
  };
}

const PRIORITY_NUMBER: Record<string, number> = { urgent: 1, high: 2, medium: 3, low: 4 };
const LINK_KINDS: { key: keyof IssueLinks; words: string }[] = [
  { key: "related", words: "link to" },
  { key: "blockedBy", words: "blocked by" },
  { key: "blocks", words: "blocks" },
];

// A retry sends an id the tracker already has and is refused: that is not a gap.
const exists = (kind: "issueRelation" | "comment", id: string): Promise<boolean> =>
  linear(`query($id: String!) { ${kind}(id: $id) { id } }`, { id }).then(
    (data) => isString(dig(data, kind, "id")),
    () => false,
  );

async function link(key: string, kind: keyof IssueLinks, other: string): Promise<void> {
  const otherId = dig(await linear(`query($id: String!) { issue(id: $id) { id } }`, { id: other }), "issue", "id");
  if (!isString(otherId)) throw linearError();
  // "blocks" points from the issue that goes first to the one that waits.
  const [from, to] = kind === "blockedBy" ? [otherId, key] : [key, otherId];
  const input = { id: derivedId(key, `${kind}:${other}`), type: kind === "related" ? "related" : "blocks", issueId: from, relatedIssueId: to };
  await linear(`mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`, { input }).catch(async (err: unknown) => {
    if (!(await exists("issueRelation", input.id))) throw err;
  });
}

/**
 * Files an issue with everything the settings and the plan ask for. `id` is
 * ours, and so are the ids of its links and its comment, so asking twice never
 * files, links or comments twice. Once the issue exists nothing here throws:
 * what could not be set is named in `missing`.
 */
export async function createLinearIssue(o: IssueToFile, commentText = configText(COMMENT_FILE)): Promise<FiledIssue> {
  // Fresh: a cycle may have ended, or a label been renamed, since the plan.
  const t = await tracker(0);
  const d = defaults(t);
  const missing: string[] = [];

  const labelNames = [o.scope, ...(o.labels ?? [])];
  const labels = labelNames.map((name) => t.labels.find((l) => same(l.name, name)) ?? null);
  // The scope label is a habit of some teams, not a rule: no complaint without it.
  labels.forEach((l, i) => !l && i > 0 && missing.push(`label ${labelNames[i]}`));
  // A plan with issue fields says which project, also when that is none.
  const project = o.project ? (t.projects.find((p) => same(p.name, o.project ?? "")) ?? null) : o.priority ? null : d.project;
  if (o.project && !project) missing.push(`project ${o.project}`);
  const priority = (o.priority && PRIORITY_NUMBER[o.priority]) || t.template?.priority || 0;

  const input = {
    id: o.id,
    teamId: t.teamId,
    title: o.title,
    description: [o.description, t.template?.text].filter(Boolean).join("\n\n"),
    labelIds: [...new Set(labels.filter(present).map((l) => l.id))],
    ...(d.state && { stateId: d.state.id }),
    ...(d.assigneeId && { assigneeId: d.assigneeId }),
    ...(d.cycle && { cycleId: d.cycle.id }),
    ...(project && { projectId: project.id }),
    ...(priority && { priority }),
  };
  let issue: unknown;
  try {
    issue = dig(await linear(`mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { identifier url } } }`, { input }), "issueCreate", "issue");
    // An answer without the new issue is handled like a lost one.
    if (!isRecord(issue)) throw linearError();
  } catch (err) {
    // An earlier try may have filed it and only its answer got lost.
    issue = dig(await linear(`query($id: String!) { issue(id: $id) { identifier url } }`, { id: o.id }).catch(() => null), "issue");
    if (!issue) throw err;
  }
  if (!isRecord(issue) || !isString(issue.identifier) || !isString(issue.url)) throw linearError();
  const filed = { id: issue.identifier, url: issue.url };

  for (const { key, words } of LINK_KINDS) {
    for (const other of o.links?.[key] ?? []) {
      await link(o.id, key, other).catch(() => missing.push(`${words} ${other}`));
    }
  }
  const comment = commentText.trim();
  if (comment) {
    const commentInput = { id: derivedId(o.id, "comment"), issueId: o.id, body: fillComment(comment, { ...filed, title: o.title }) };
    await linear(`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, { input: commentInput }).catch(async () => {
      if (!(await exists("comment", commentInput.id))) missing.push("the comment");
    });
  }

  try {
    return { ...filed, ...(await readBack(o, { state: d.state, assigneeId: d.assigneeId, cycle: d.cycle, project, priority, comment: Boolean(comment) }, missing)) };
  } catch (err) {
    return { ...filed, missing: [...missing, `the check of the filed issue (${errorText(err)})`] };
  }
}

interface Wanted {
  state: Named | null;
  assigneeId: string | null;
  cycle: Named | null;
  project: Named | null;
  priority: number;
  comment: boolean;
}

// The tracker's own view of the issue: what it says, not what was sent.
async function readBack(o: IssueToFile, wanted: Wanted, missing: string[]): Promise<Pick<FiledIssue, "filedAs" | "missing">> {
  const data = await linear(
    `query($id: String!) { issue(id: $id) {
      priority priorityLabel description
      state { id name } assignee { id name } project { id name } cycle { id number name }
      labels { nodes { name } }
      relations { nodes { id } } inverseRelations { nodes { id } }
      comments { nodes { id } }
    } }`,
    { id: o.id },
  );
  const issue = dig(data, "issue");
  if (!isRecord(issue)) throw linearError();
  const id = (key: string) => dig(issue, key, "id");
  const name = (key: string) => textOrNull(dig(issue, key, "name"));
  const labels = asList(dig(issue, "labels", "nodes")).map((l) => dig(l, "name")).filter(isString);
  const links = asList(dig(issue, "relations", "nodes")).length + asList(dig(issue, "inverseRelations", "nodes")).length;
  const comments = asList(dig(issue, "comments", "nodes")).length;
  const asked = LINK_KINDS.reduce((n, { key }) => n + (o.links?.[key]?.length ?? 0), 0);

  const gaps = [...missing];
  const gap = (what: string) => !gaps.includes(what) && gaps.push(what);
  if (!isString(issue.description) || !issue.description.trim()) gap("the text");
  if (wanted.state && id("state") !== wanted.state.id) gap(`status ${wanted.state.name}`);
  if (wanted.priority && issue.priority !== wanted.priority) gap("priority");
  if (wanted.assigneeId && id("assignee") !== wanted.assigneeId) gap("assignee");
  if (wanted.project && id("project") !== wanted.project.id) gap(`project ${wanted.project.name}`);
  if (wanted.cycle && id("cycle") !== wanted.cycle.id) gap(`cycle ${wanted.cycle.name}`);
  for (const label of o.labels ?? []) if (!labels.some((l) => same(l, label))) gap(`label ${label}`);
  if (links < asked && !gaps.some((g) => LINK_KINDS.some((k) => g.startsWith(k.words)))) gap("a link");
  if (wanted.comment && !comments) gap("the comment");

  const cycleName = name("cycle") ?? (isNumber(dig(issue, "cycle", "number")) ? `Cycle ${String(dig(issue, "cycle", "number"))}` : null);
  const filedAs = [
    name("state"),
    isNumber(issue.priority) && issue.priority > 0 ? `${String(issue.priorityLabel)} priority` : "no priority",
    name("assignee") ?? "nobody assigned",
    name("project") ?? "no project",
    cycleName ?? "no cycle",
    labels.length ? `labels ${labels.join(", ")}` : "no labels",
    `${links} linked`,
    comments ? "comment posted" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return { filedAs, ...(gaps.length && { missing: gaps }) };
}
