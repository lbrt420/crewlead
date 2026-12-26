// Removes what dead runs left in Docker and in the data folder. A run that is
// killed (out of memory, a reboot, a closed terminal) skips its own cleanup,
// and containers, networks and volumes pile up.
//
// Only things that are provably this crewlead's are touched: they carry its
// instance label, or have the exact name a run's services got before labels
// existed. Never a blanket prune.

import { execFile } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { cacheVolume, hostTools, removeBuildContainers } from "./app-build.mts";
import { sweepEgress } from "./egress.mts";
import { hostEnv } from "./host-env.mts";
import { INSTANCE_KEY, INSTANCE_LABEL, ROLE_KEY, RUN_LABEL } from "./labels.mts";

const exec = promisify(execFile);

export type Docker = (args: string[]) => Promise<string>;
const hostDocker: Docker = async (args) => (await exec("docker", args, { env: hostEnv("docker"), timeout: 60_000, maxBuffer: 4 * 1024 * 1024 })).stdout;

export interface Found {
  name: string;
  /** The run it belongs to, or null when that cannot be told: then it is not ours to remove. */
  run: string | null;
  role: string;
}

/**
 * The run of a service container or network from before they had labels:
 * "sc-abc-12-mongo" or "sc-abc-12". Anything else that starts with "sc-" is
 * somebody else's.
 */
export function legacyRunOf(name: string, kind: "container" | "network", issueIdRe: RegExp): string | null {
  const m = kind === "container" ? /^sc-(.+)-(?:mongo|redis)$/.exec(name) : /^sc-(.+)$/.exec(name);
  const id = m?.[1]?.toUpperCase();
  return id && issueIdRe.test(id) ? id : null;
}

/**
 * Parses `name<TAB>run<TAB>role<TAB>instance` lines, as the list calls below
 * ask for them. With `legacy` the lines come from a search by name, which
 * also finds what another crewlead on this Docker made: anything that carries
 * a run or an instance label has an owner and is skipped, and only a thing
 * with no label at all gets its run from its name.
 */
export function parseListing(text: string, legacy?: (name: string) => string | null): Found[] {
  const out: Found[] = [];
  for (const line of text.split("\n")) {
    const [name, run = "", role = "", instance = ""] = line.split("\t").map((part) => part.trim());
    if (!name) continue;
    if (!legacy) out.push({ name, run: run || null, role });
    else if (!run && !instance) out.push({ name, run: legacy(name), role });
  }
  return out;
}

/**
 * Which of the found things may go: the run is known and not alive, and the
 * thing is older than `minAgeMs`. The age matters because the list of live
 * runs is a moment old: a run that started since must not lose its parts.
 */
export function pickLeftovers<T extends Found>(
  items: T[],
  created: Map<string, number | null>,
  o: { live: Iterable<string>; now: number; minAgeMs: number },
): T[] {
  const live = new Set([...o.live].map((id) => id.toLowerCase()));
  return items.filter((item) => {
    if (!item.run || live.has(item.run.toLowerCase())) return false;
    const at = created.get(item.name);
    // No date means it is gone already, or too odd to judge: leave it.
    return at !== null && at !== undefined && Number.isFinite(at) && o.now - at >= o.minAgeMs;
  });
}

export interface SweepReport {
  containers: string[];
  networks: string[];
  volumes: string[];
  /** Networks a container still holds on to. The next sweep gets them. */
  inUse: string[];
  /** Per issue build caches and walkthrough work folders removed for their age. */
  aged: string[];
  /** What could not be looked at or removed, for the log. */
  problems: string[];
}

const FORMAT = `{{.Names}}\t{{.Label "${RUN_LABEL}"}}\t{{.Label "${ROLE_KEY}"}}\t{{.Label "${INSTANCE_KEY}"}}`;
const FORMAT_ONE = FORMAT.replace(".Names", ".Name");

/**
 * Removes the Docker leftovers of every run that is not in `live`.
 * Injectable, so tests need no Docker.
 */
export async function sweepDocker(o: {
  live: string[];
  issueIdRe: RegExp;
  minAgeMs?: number;
  now?: number;
  docker?: Docker;
  /** The existing sweeps, replaceable in tests. */
  egress?: typeof sweepEgress;
  buildContainers?: (runId: string) => Promise<number>;
}): Promise<SweepReport> {
  const docker = o.docker ?? hostDocker;
  const minAgeMs = o.minAgeMs ?? 10 * 60_000;
  const select = { live: o.live, now: o.now ?? Date.now(), minAgeMs };
  const report: SweepReport = { containers: [], networks: [], volumes: [], inUse: [], aged: [], problems: [] };
  const attempt = async <T,>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      report.problems.push(`${what}: ${String((err as { stderr?: string }).stderr || (err as Error).message).trim().split("\n")[0]}`);
      return null;
    }
  };
  const ages = async (items: Found[], inspect: string[], field: string) => {
    const map = new Map<string, number | null>();
    for (const item of items) {
      // As JSON: a network's plain date ends in a zone name Date.parse refuses.
      const at = await docker([...inspect, "--format", field, item.name]).then((t) => Date.parse(String(JSON.parse(t))), () => Number.NaN);
      map.set(item.name, Number.isFinite(at) ? at : null);
    }
    return map;
  };
  const dead = (items: Found[]) => {
    const live = new Set(o.live.map((id) => id.toLowerCase()));
    return items.filter((item) => item.run && !live.has(item.run.toLowerCase()));
  };

  // Gateways, their two networks and their secret files.
  const egress = await attempt("egress sweep", () => (o.egress ?? sweepEgress)(o.live, minAgeMs));
  if (egress) {
    report.containers.push(...egress.containers);
    report.networks.push(...egress.networks);
    report.inUse.push(...egress.inUse);
  }

  // Containers first: a network or a volume one still uses cannot go.
  const containers = await attempt("listing containers", async () => {
    const labelled = parseListing(await docker(["ps", "--all", "--filter", `label=${INSTANCE_LABEL}`, "--format", FORMAT]));
    const byName = parseListing(await docker(["ps", "--all", "--filter", "name=^sc-", "--format", FORMAT]), (n) => legacyRunOf(n, "container", o.issueIdRe));
    const seen = new Set(labelled.map((c) => c.name));
    return [...labelled, ...byName.filter((c) => !seen.has(c.name))].filter((c) => c.role !== "egress");
  });
  if (containers) {
    const candidates = dead(containers);
    const old = pickLeftovers(candidates, await ages(candidates, ["inspect"], "{{json .Created}}"), select);
    const builds = new Set<string>();
    for (const c of old) {
      if (c.role === "app-build") {
        builds.add(c.run!);
        continue;
      }
      // -v: the data volumes of a database go with it.
      if ((await attempt(`removing ${c.name}`, () => docker(["rm", "--force", "--volumes", c.name]))) !== null) report.containers.push(c.name);
    }
    for (const run of builds) {
      const n = await attempt(`removing build containers of ${run}`, () => (o.buildContainers ?? ((id) => removeBuildContainers(hostTools, id)))(run));
      if (n) report.containers.push(`${n} build container${n === 1 ? "" : "s"} of ${run}`);
    }
  }

  const networks = await attempt("listing networks", async () => {
    const labelled = parseListing(await docker(["network", "ls", "--filter", `label=${INSTANCE_LABEL}`, "--format", FORMAT_ONE]));
    const byName = parseListing(await docker(["network", "ls", "--filter", "name=sc-", "--format", FORMAT_ONE]), (n) => legacyRunOf(n, "network", o.issueIdRe));
    const seen = new Set(labelled.map((n) => n.name));
    return [...labelled, ...byName.filter((n) => !seen.has(n.name))].filter((n) => n.role !== "egress");
  });
  if (networks) {
    const candidates = dead(networks);
    for (const net of pickLeftovers(candidates, await ages(candidates, ["network", "inspect"], "{{json .Created}}"), select)) {
      // Fails while a container is still attached, which is then somebody
      // else's to remove first.
      if (await docker(["network", "rm", net.name]).then(() => true, () => false)) report.networks.push(net.name);
      else report.inUse.push(net.name);
    }
  }

  // Only volumes no container uses. Build caches are kept on purpose and have
  // their own rule (see sweepAged).
  const volumes = await attempt("listing volumes", async () =>
    parseListing(await docker(["volume", "ls", "--filter", `label=${INSTANCE_LABEL}`, "--filter", "dangling=true", "--format", FORMAT_ONE])).filter((v) => v.role !== "app-build"),
  );
  if (volumes) {
    const candidates = dead(volumes);
    for (const v of pickLeftovers(candidates, await ages(candidates, ["volume", "inspect"], "{{json .CreatedAt}}"), select)) {
      if ((await attempt(`removing volume ${v.name}`, () => docker(["volume", "rm", v.name]))) !== null) report.volumes.push(v.name);
    }
  }
  return report;
}

/**
 * Removes, for runs that are not alive, the per issue build cache volumes and
 * the walkthrough work folders that are older than `days`. Off with 0. The
 * videos a report links to are copies under reports/ and stay.
 */
export async function sweepAged(o: {
  days: number;
  live: string[];
  dataDir: string;
  issueIdRe: RegExp;
  now?: number;
  docker?: Docker;
}): Promise<{ removed: string[]; problems: string[] }> {
  const out = { removed: [] as string[], problems: [] as string[] };
  if (!(o.days > 0)) return out;
  const docker = o.docker ?? hostDocker;
  const now = o.now ?? Date.now();
  const live = new Set(o.live.map((id) => id.toLowerCase()));
  const old = (at: number) => Number.isFinite(at) && now - at >= o.days * 24 * 60 * 60_000;

  try {
    const caches = parseListing(await docker(["volume", "ls", "--filter", `label=${ROLE_KEY}=app-build`, "--filter", `label=${INSTANCE_LABEL}`, "--filter", "dangling=true", "--format", FORMAT_ONE]));
    for (const v of caches) {
      // The shared cache is the owner's to remove.
      if (v.name === cacheVolume("", "shared") || !v.run || !o.issueIdRe.test(v.run.toUpperCase()) || live.has(v.run.toLowerCase())) continue;
      const at = await docker(["volume", "inspect", "--format", "{{json .CreatedAt}}", v.name]).then((t) => Date.parse(String(JSON.parse(t))), () => Number.NaN);
      if (!old(at)) continue;
      // By the listed name, which the instance filter vouched for: a volume
      // from before names carried the instance is found this way too.
      await docker(["volume", "rm", v.name]);
      out.removed.push(`build cache of ${v.run}`);
    }
  } catch (err) {
    out.problems.push(`build caches: ${(err as Error).message.split("\n")[0]}`);
  }

  const videos = path.join(o.dataDir, "video");
  for (const entry of await readdir(videos, { withFileTypes: true }).catch(() => [])) {
    // Anything else in the folder was not put there by a run.
    if (!entry.isDirectory() || !o.issueIdRe.test(entry.name) || live.has(entry.name.toLowerCase())) continue;
    const dir = path.join(videos, entry.name);
    const info = await stat(dir).catch(() => null);
    if (!info || !old(info.mtimeMs)) continue;
    try {
      await rm(dir, { recursive: true, force: true });
      out.removed.push(`walkthrough work files of ${entry.name}`);
    } catch (err) {
      out.problems.push(`${dir}: ${(err as Error).message}`);
    }
  }
  return out;
}

/** One line per thing that was done, for the server log or the run log. */
export function reportLines(r: SweepReport, aged: { removed: string[]; problems: string[] } = { removed: [], problems: [] }): string[] {
  return [
    ...r.containers.map((n) => `removed container ${n}`),
    ...r.networks.map((n) => `removed network ${n}`),
    ...r.volumes.map((n) => `removed volume ${n}`),
    ...r.inUse.map((n) => `network ${n} is still in use, left for the next cleanup`),
    ...aged.removed.map((n) => `removed ${n} (older than "sandbox.cleanupDays")`),
    ...[...r.problems, ...aged.problems].map((p) => `could not finish: ${p}`),
  ];
}
