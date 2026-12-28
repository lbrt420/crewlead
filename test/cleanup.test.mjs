// What a cleanup picks, and the Docker arguments of a run's containers. No Docker.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { containerArgs, resolveBuildSettings } from "../src/lib/app-build.mts";
import { legacyRunOf, parseListing, pickLeftovers, reportLines, sweepAged, sweepDocker } from "../src/lib/cleanup.mts";
import { buildEgressEnv, sandboxEgressEnv, withoutCredentials } from "../src/lib/egress.mts";
import { sandboxFilters, sandboxHardening } from "../src/lib/hardening.mts";
import { INSTANCE_TAG } from "../src/lib/labels.mts";
import { serviceNames, serviceRunArgs, sharedDbName, sharedMongoName } from "../src/lib/services.mts";

const ID = /^(ABC|CHAT)-\d+$/;
const NOW = Date.parse("2026-01-10T12:00:00Z");
const OLD = "2026-01-10T10:00:00Z";
const FRESH = "2026-01-10T11:58:00Z";

test("names from before labels: only exact service names of a real run id", () => {
  assert.equal(legacyRunOf("sc-abc-12-mongo", "container", ID), "ABC-12");
  assert.equal(legacyRunOf("sc-chat-3-redis", "container", ID), "CHAT-3");
  assert.equal(legacyRunOf("sc-abc-12", "network", ID), "ABC-12");
  for (const name of ["sc-abc-12-postgres", "sc-other-1-mongo", "sc-abc-mongo", "my-sc-abc-12-mongo", "sc-abc-12-mongo-2"]) {
    assert.equal(legacyRunOf(name, "container", ID), null, name);
  }
  for (const name of ["sc-abc-12-inner", "sc-", "sc-prod", "scb-abc-12"]) assert.equal(legacyRunOf(name, "network", ID), null, name);
});

test("only dead runs' things that are old enough are picked", () => {
  const items = [
    { name: "dead-old", run: "ABC-1", role: "service" },
    { name: "dead-fresh", run: "ABC-2", role: "service" },
    { name: "live-old", run: "ABC-3", role: "sandbox" },
    { name: "nobody", run: null, role: "" },
    { name: "no-date", run: "ABC-4", role: "service" },
  ];
  const created = new Map([["dead-old", Date.parse(OLD)], ["dead-fresh", Date.parse(FRESH)], ["live-old", Date.parse(OLD)], ["nobody", Date.parse(OLD)], ["no-date", null]]);
  const picked = pickLeftovers(items, created, { live: ["abc-3"], now: NOW, minAgeMs: 10 * 60_000 });
  assert.deepEqual(picked.map((i) => i.name), ["dead-old"]);
});

// A Docker that answers from a table and records what was removed.
function fakeDocker(world) {
  const calls = [];
  const docker = async (args) => {
    calls.push(args.join(" "));
    const has = (...words) => words.every((w) => args.includes(w));
    if (has("ps", "--all")) return args.includes("name=^sc-") ? world.containersByName ?? "" : world.containers ?? "";
    if (has("network", "ls")) return args.includes("name=sc-") ? world.networksByName ?? "" : world.networks ?? "";
    if (has("volume", "ls")) return args.some((a) => a.includes("app-build")) ? world.caches ?? "" : world.volumes ?? "";
    if (args.includes("{{json .Created}}") || args.includes("{{json .CreatedAt}}")) return JSON.stringify(world.created?.[args.at(-1)] ?? OLD);
    if (has("network", "rm") && world.busy?.includes(args.at(-1))) throw new Error("network has active endpoints");
    return "";
  };
  return { docker, calls, removed: () => calls.filter((c) => /^(rm|network rm|volume rm) /.test(c)) };
}

test("a sweep removes dead runs' containers, networks and volumes, and nothing else", async () => {
  const d = fakeDocker({
    containers: [
      "sandcastle-1\tABC-1\tsandbox",
      "sc-abc-1-mongo\tABC-1\tservice",
      "sandcastle-9\tABC-9\tsandbox",
      "crewlead-build-abc-1-ff\tABC-1\tapp-build",
      "sc-abc-1-gateway\tABC-1\tegress",
      "sc-abc-7-redis\tABC-7\tservice",
    ].join("\n"),
    // A search by name also finds what another crewlead on this Docker runs:
    // its labelled things (ABC-5, ABC-6) are never this one's to remove.
    containersByName: [
      "sc-abc-1-mongo\tABC-1\tservice\t0123456789ab",
      "sc-abc-2-redis\t\t\t",
      "sc-someone-else\t\t\t",
      "sc-abc-5-mongo\tABC-5\tservice\tffffffffffff",
      "sc-abc-6-redis\t\t\tffffffffffff",
      "sc-abc-4-mongo\tABC-4\tservice\t",
    ].join("\n"),
    networks: "sc-abc-1\tABC-1\tservice\nsc-abc-1-inner\tABC-1\tegress\nsc-abc-9\tABC-9\tservice",
    networksByName: "sc-abc-2\t\t\t\nsc-abc-3\t\t\t\nsc-prod\t\t\t\nsc-abc-5\tABC-5\tservice\tffffffffffff\nsc-abc-6\t\t\tffffffffffff",
    volumes: "vol-dead\tABC-1\t\nvol-live\tABC-9\t\nvol-cache\tABC-1\tapp-build",
    created: { "sc-abc-7-redis": FRESH },
    busy: ["sc-abc-3"],
  });
  const builds = [];
  const report = await sweepDocker({
    live: ["ABC-9"],
    issueIdRe: ID,
    now: NOW,
    docker: d.docker,
    egress: async (live) => (assert.deepEqual(live, ["ABC-9"]), { containers: ["sc-abc-1-gateway"], networks: ["sc-abc-1-inner"], inUse: [] }),
    buildContainers: async (run) => (builds.push(run), 1),
  });
  assert.deepEqual(d.removed(), [
    "rm --force --volumes sandcastle-1",
    "rm --force --volumes sc-abc-1-mongo",
    "rm --force --volumes sc-abc-2-redis",
    "network rm sc-abc-1",
    "network rm sc-abc-2",
    "network rm sc-abc-3",
    "volume rm vol-dead",
  ]);
  assert.deepEqual(builds, ["ABC-1"]);
  assert.deepEqual(report.inUse, ["sc-abc-3"]);
  assert.deepEqual(report.volumes, ["vol-dead"]);
  assert.deepEqual(report.problems, []);
  // The gateway's own things are the egress sweep's, and are reported once.
  assert.equal(report.containers.filter((c) => c === "sc-abc-1-gateway").length, 1);
  assert.ok(reportLines(report).includes("network sc-abc-3 is still in use, left for the next cleanup"));
  // Only this crewlead's own things are ever listed by label.
  assert.ok(d.calls.filter((c) => /^(ps|network ls|volume ls) /.test(c) && c.includes("label=")).every((c) => /label=crewlead\.instance=[0-9a-f]{12}/.test(c)));
  // Never anything broader than one named thing.
  assert.ok(!d.calls.some((c) => /prune/.test(c)));
});

test("a sweep that cannot list one kind still does the others, and says so", async () => {
  const d = fakeDocker({ volumes: "vol-dead\tABC-1\t" });
  const docker = async (args) => {
    if (args[0] === "ps") throw Object.assign(new Error("x"), { stderr: "Cannot connect to the Docker daemon\nmore" });
    return d.docker(args);
  };
  const report = await sweepDocker({ live: [], issueIdRe: ID, now: NOW, docker, egress: async () => ({ containers: [], networks: [], inUse: [] }) });
  assert.deepEqual(report.volumes, ["vol-dead"]);
  assert.deepEqual(report.problems, ["listing containers: Cannot connect to the Docker daemon"]);
});

test("age cleanup is off by default, and spares live runs, the shared cache and fresh things", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crewlead-cleanup-test-"));
  const mk = async (name, daysOld) => {
    const dir = path.join(dataDir, "video", name);
    await mkdir(dir, { recursive: true });
    const at = new Date(NOW - daysOld * 86_400_000);
    await utimes(dir, at, at);
  };
  await mk("ABC-1", 40);
  await mk("ABC-2", 2);
  await mk("ABC-9", 40);
  await mk("not-a-run", 40);
  const d = fakeDocker({
    // The shared cache carries the label of the run that first made it.
    caches: `crewlead-build-cache-abc-1\tABC-1\tapp-build\ncrewlead-build-cache-abc-9\tABC-9\tapp-build\ncrewlead-build-cache-${INSTANCE_TAG}-shared\tABC-3\tapp-build\ncrewlead-build-cache-abc-2\tABC-2\tapp-build`,
    created: { "crewlead-build-cache-abc-1": "2025-11-01T00:00:00Z", "crewlead-build-cache-abc-9": "2025-11-01T00:00:00Z", "crewlead-build-cache-abc-2": FRESH },
  });
  const common = { live: ["ABC-9"], dataDir, issueIdRe: ID, now: NOW, docker: d.docker };

  assert.deepEqual(await sweepAged({ ...common, days: 0 }), { removed: [], problems: [] });
  assert.deepEqual(d.removed(), []);

  const done = await sweepAged({ ...common, days: 30 });
  // By the name Docker listed, so a cache from before names carried the instance goes too.
  assert.deepEqual(d.removed(), ["volume rm crewlead-build-cache-abc-1"]);
  assert.deepEqual(done.removed, ["build cache of ABC-1", "walkthrough work files of ABC-1"]);
  const there = async (name) => Boolean(await stat(path.join(dataDir, "video", name)).catch(() => null));
  assert.deepEqual([await there("ABC-1"), await there("ABC-2"), await there("ABC-9"), await there("not-a-run")], [false, true, true, true]);
});

test("listing lines: run from the label, else from the exact name, else nobody's", () => {
  const text = "a\tABC-1\tservice\t0123456789ab\nsc-abc-2-mongo\t\t\t\nstray\t\t\t\nsc-abc-3-mongo\t\t\tffffffffffff\n\n";
  assert.deepEqual(parseListing(text), [
    { name: "a", run: "ABC-1", role: "service" },
    { name: "sc-abc-2-mongo", run: null, role: "" },
    { name: "stray", run: null, role: "" },
    { name: "sc-abc-3-mongo", run: null, role: "" },
  ]);
  // By name: only what has no label at all, so nothing another crewlead made.
  assert.deepEqual(parseListing(text, (n) => legacyRunOf(n, "container", ID)), [
    { name: "sc-abc-2-mongo", run: "ABC-2", role: "" },
    { name: "stray", run: null, role: "" },
  ]);
  // Today's names carry the instance and never read as a legacy name.
  assert.equal(legacyRunOf(serviceNames("ABC-2").mongo, "container", ID), null);
  assert.equal(legacyRunOf(serviceNames("ABC-2").network, "network", ID), null);
});

test("the sandbox drops every capability, cannot gain one, and carries the run's labels", () => {
  const h = sandboxHardening("ABC-12");
  assert.deepEqual(h.capDrop, ["ALL"]);
  const args = h.runArgs.join(" ");
  assert.match(args, /--security-opt no-new-privileges/);
  assert.match(args, /--label crewlead\.run=ABC-12 --label crewlead\.role=sandbox/);
  // The one capability Sandcastle's own root step needs, and no other.
  assert.deepEqual(h.runArgs.filter((a, i) => h.runArgs[i - 1] === "--cap-add"), ["CHOWN"]);
  assert.ok(!/privileged|--read-only/.test(args));
  const filters = sandboxFilters("ABC-12");
  assert.deepEqual(filters.slice(0, 2), ["label=crewlead.run=ABC-12", "label=crewlead.role=sandbox"]);
  assert.match(filters[2], /^label=crewlead\.instance=[0-9a-f]{12}$/);
});

test("the databases run as their own user with nothing extra, on the network they are given", () => {
  const n = serviceNames("ABC-12");
  const base = `sc-${INSTANCE_TAG}-abc-12`;
  assert.deepEqual(n, { network: base, mongo: `${base}-mongo`, redis: `${base}-redis` });
  for (const [kind, user, image] of [["mongo", "mongodb", "mongo:7"], ["redis", "redis", "redis:7-alpine"]]) {
    const args = serviceRunArgs({ kind, name: n[kind], network: "sc-abc-12-inner", runId: "ABC-12" });
    const text = args.join(" ");
    assert.match(text, new RegExp(`--user ${user} `));
    assert.match(text, /--cap-drop ALL --security-opt no-new-privileges/);
    assert.match(text, /--network sc-abc-12-inner /);
    assert.match(text, /--label crewlead\.run=ABC-12 --label crewlead\.role=service --label crewlead\.instance=[0-9a-f]{12} /);
    assert.match(text, /--pids-limit \d+ --memory (\S+) --memory-swap \1 /);
    assert.ok(args.includes(image));
    // Mongo dies with Docker's default of 1024 open files once tests make a few databases.
    assert.equal(/--ulimit nofile=64000:64000 /.test(text), kind === "mongo");
    // No port is ever published, and every data volume carries the run's label.
    assert.ok(!args.some((a) => a === "-p" || a === "--publish" || a === "--privileged"));
    const mounts = args.filter((a, i) => args[i - 1] === "--mount");
    assert.ok(mounts.length >= 1 && mounts.every((m) => /^type=volume,dst=\/data[\w/]*,volume-label=crewlead\.run=ABC-12,volume-label=crewlead\.instance=[0-9a-f]{12}$/.test(m)));
  }
});

test("the shared Mongo belongs to no run, answers to the run's old name and gives each run a database", () => {
  const args = serviceRunArgs({ kind: "mongo", name: sharedMongoName(), network: "sc-abc-12-inner", runId: null, alias: "sc-abc-12-mongo" });
  const text = args.join(" ");
  assert.equal(sharedMongoName(), `sc-${INSTANCE_TAG}-shared-mongo`);
  // A run label would let the cleanup after one dead run remove it under the others.
  assert.ok(!text.includes("crewlead.run="));
  assert.match(text, /--network sc-abc-12-inner --network-alias sc-abc-12-mongo --label crewlead\.role=service --label crewlead\.instance=/);
  assert.match(text, /--cap-drop ALL --security-opt no-new-privileges/);
  assert.match(text, /--memory 2g --memory-swap 2g /);
  assert.match(text, /--ulimit nofile=64000:64000 /);
  assert.ok(!args.some((a) => a === "-p" || a === "--publish"));
  assert.equal(sharedDbName("ABC-12"), "agent_abc_12");
  assert.notEqual(sharedDbName("ABC-12"), sharedDbName("ABC-13"));
});

test("the build container gets its gateway's proxy, and never a secret", () => {
  const env = buildEgressEnv({ host: "172.30.0.2", port: 3128 });
  assert.equal(env.HTTPS_PROXY, "http://172.30.0.2:3128");
  assert.equal(env.https_proxy, env.HTTPS_PROXY);
  assert.match(env.JAVA_TOOL_OPTIONS, /-Dhttps\.proxyHost=172\.30\.0\.2 -Dhttps\.proxyPort=3128/);
  assert.ok(!Object.keys(env).some((k) => /ANTHROPIC|CLAUDE|TOKEN|SECRET/i.test(k)));

  const settings = resolveBuildSettings({}, { apiPort: 4000, expand: (p) => p });
  const args = containerArgs({ name: "crewlead-build-abc-1-aa", issueId: "ABC-1", settings, network: "scb-abc-1-inner", env });
  assert.ok(args.includes(`HTTPS_PROXY=${env.HTTPS_PROXY}`));
  assert.equal(args[args.indexOf("--network") + 1], "scb-abc-1-inner");
  assert.throws(() => containerArgs({ name: "crewlead-build-abc-1-aa", issueId: "ABC-1", settings, env: { "BAD KEY": "x" } }), /variable/);
  assert.throws(() => containerArgs({ name: "crewlead-build-abc-1-aa", issueId: "ABC-1", settings, env: { A: "x\ny" } }), /variable/);
});

test("with the gateway on, no Claude credential is left for a step, and the gateway's names win", () => {
  const fromFile = { CLAUDE_CODE_OAUTH_TOKEN: "real", ANTHROPIC_API_KEY: "real", ANTHROPIC_AUTH_TOKEN: "real", NPM_CONFIG_FUND: "false", ANTHROPIC_BASE_URL: "http://elsewhere" };
  const agentEnv = withoutCredentials(fromFile);
  assert.deepEqual(Object.keys(agentEnv).sort(), ["ANTHROPIC_BASE_URL", "NPM_CONFIG_FUND"]);
  const boxEnv = sandboxEgressEnv({ gatewayIp: "172.30.0.2", hostAddress: null, secret: "s".repeat(64), noProxy: ["sc-abc-1-mongo"] });
  // What main.mts gives a step: sandbox.env minus what the container already holds.
  const stepEnv = Object.fromEntries(Object.entries(agentEnv).filter(([key]) => !(key in boxEnv)));
  assert.deepEqual(stepEnv, { NPM_CONFIG_FUND: "false" });
  assert.equal(boxEnv.ANTHROPIC_BASE_URL, "http://172.30.0.2:8080");
  assert.match(boxEnv.NO_PROXY, /sc-abc-1-mongo/);
  assert.ok(!Object.values({ ...boxEnv, ...stepEnv }).includes("real"));
});
