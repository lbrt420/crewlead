// Private databases per run (as the config asks for), on a Docker network only that run's
// sandbox joins. The walkthrough boots the real app against them, so an
// agent never touches stage or production data.
//
// With "services.sharedMongo" all runs use one Mongo instead: it joins each
// run's network, every run gets its own database name, and it is removed
// when the last run leaves.

import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config, dataDir } from "../config.mts";
import { INSTANCE_LABEL, INSTANCE_TAG, RUN_LABEL, roleLabel, runName } from "./labels.mts";

const exec = promisify(execFile);

export const SERVICE_ROLE = roleLabel("service");

export interface RunServices {
  network: string;
  env: Record<string, string>;
  stop: () => Promise<void>;
}

const docker = (args: string[]) => exec("docker", args, { timeout: 120_000 });

/** The Docker names of a run's services. The network is only made when the run has no gateway. */
export function serviceNames(issueId: string) {
  const base = runName("sc-", issueId);
  return { network: base, mongo: `${base}-mongo`, redis: `${base}-redis` };
}

const IMAGES = {
  // Each runs as the image's own user from the first moment. The stock entry
  // script starts as root and steps down, which needs capabilities.
  mongo: { image: "mongo:7", user: "mongodb", memory: "1g", cpus: "1", pids: "1024", files: "64000", data: ["/data/db", "/data/configdb"], args: ["--quiet"] },
  redis: { image: "redis:7-alpine", user: "redis", memory: "256m", cpus: "0.5", pids: "128", files: "", data: ["/data"], args: [] as string[] },
} as const;

// A cap, not a reservation: several runs' tests can hit it at once.
const SHARED_MEMORY = "2g";

/** The one Mongo all runs of this crewlead share. */
export const sharedMongoName = () => `sc-${INSTANCE_TAG}-shared-mongo`;

/** A run's own database in the shared Mongo: "agent_abc_12". */
export const sharedDbName = (issueId: string) => `agent_${issueId.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;

const quiet = (args: string[]): string | null => {
  try {
    return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
  } catch {
    return null;
  }
};

/**
 * Runs join and leave from their own processes. Without this, one run could
 * remove the Mongo as "unused" in the moment another one joins it. Blocking
 * on purpose: the leave also runs in signal handlers.
 */
function withSharedLock<T>(waitMs: number, fn: () => T): T | null {
  const lock = path.join(dataDir, "shared-mongo.lock");
  mkdirSync(dataDir, { recursive: true });
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(path.join(lock, "pid"), String(process.pid));
      break;
    } catch {
      // A holder that died never unlocks: its process is gone, or (when the
      // pid was reused or never written) the lock is older than anything here takes.
      try {
        const age = Date.now() - statSync(lock).mtimeMs;
        let alive = true;
        try {
          process.kill(Number(readFileSync(path.join(lock, "pid"), "utf8")), 0);
        } catch (err) {
          // No pid file yet means the holder is between its two writes.
          alive = (err as NodeJS.ErrnoException).code === "ENOENT" ? age < 5_000 : (err as NodeJS.ErrnoException).code === "EPERM";
        }
        if (!alive || age > 3 * 60_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        // Gone in between: try again.
      }
      if (Date.now() > end) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// Only [a-z0-9_] reaches here (see sharedDbName), so it is safe inside the script.
const dropScript = (dbName: string) =>
  `db.adminCommand({listDatabases:1,nameOnly:true}).databases.map(d=>d.name).filter(n=>n==="${dbName}"||n.startsWith("${dbName}_")).forEach(n=>db.getSiblingDB(n).dropDatabase())`;

/**
 * Empties a run's databases in the shared Mongo: an earlier attempt of the
 * same issue may have left data while other runs kept the Mongo alive.
 */
function dropRunDatabases(dbName: string) {
  const name = sharedMongoName();
  // A Mongo that was just started needs a moment before it answers.
  for (let i = 0; i < 30; i++) {
    if (quiet(["exec", name, "mongosh", "--quiet", "--eval", dropScript(dbName)]) !== null) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  throw new Error("The shared Mongo did not answer within 30 seconds.");
}

/** Puts the shared Mongo on a run's network under `alias`, starting it when it is not up, with the run's database empty. */
export function joinSharedMongo(network: string, alias: string, dbName: string) {
  const name = sharedMongoName();
  const done = withSharedLock(90_000, () => {
    if (quiet(["inspect", "--format", "{{.State.Running}}", name])?.trim() === "true") {
      execFileSync("docker", ["network", "connect", "--alias", alias, network, name], { stdio: "ignore", timeout: 60_000 });
    } else {
      // Stopped or half made: the name must be free.
      quiet(["rm", "-f", "-v", name]);
      execFileSync("docker", serviceRunArgs({ kind: "mongo", name, network, runId: null, alias }), { stdio: "ignore", timeout: 120_000 });
    }
    dropRunDatabases(dbName);
    return true;
  });
  if (!done) throw new Error("The shared Mongo is busy: another run held its lock for over 90 seconds.");
}

/** Takes the shared Mongo off a run's network, and removes it when no run is left on it. */
export function leaveSharedMongo(network: string) {
  const name = sharedMongoName();
  const left = withSharedLock(20_000, () => {
    quiet(["network", "disconnect", "-f", network, name]);
    const nets = quiet(["inspect", "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", name]);
    // null: no such container. Removing with its data gives the next run a clean one.
    if (nets !== null && !nets.trim()) quiet(["rm", "-f", "-v", name]);
    return true;
  });
  // No lock: still let go of the network, so the run's cleanup can remove it.
  if (!left) quiet(["network", "disconnect", "-f", network, name]);
}

/**
 * For the cleanup of dead runs: a killed run never leaves, and its network
 * cannot be removed while the shared Mongo sits on it.
 */
export function sweepSharedMongo(live: string[], minAgeMs = 10 * 60_000): string[] {
  const name = sharedMongoName();
  const nets = quiet(["inspect", "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", name]);
  if (nets === null) return [];
  if (!nets.trim()) {
    // A leave that could not get the lock lets go without removing. Looked at
    // again under the lock: a run may be joining right now.
    const gone = withSharedLock(20_000, () => {
      const now = quiet(["inspect", "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", name]);
      return now !== null && !now.trim() && quiet(["rm", "-f", "-v", name]) !== null;
    });
    return gone ? ["no network (removed, no run was using it)"] : [];
  }
  const alive = new Set(live.map((id) => id.toLowerCase()));
  const out: string[] = [];
  for (const net of nets.split(/\s+/).filter(Boolean)) {
    const run = quiet(["network", "inspect", "--format", `{{index .Labels "${RUN_LABEL}"}}`, net])?.trim();
    if (!run || alive.has(run.toLowerCase())) continue;
    // The list of live runs is a moment old: a run that just started is not in it yet.
    const made = Date.parse(String(JSON.parse(quiet(["network", "inspect", "--format", "{{json .Created}}", net]) || "null")));
    if (!Number.isFinite(made) || Date.now() - made < minAgeMs) continue;
    leaveSharedMongo(net);
    out.push(net);
  }
  return out;
}

/** The `docker run` arguments of one service. Pure, so tests can read them. */
export function serviceRunArgs(o: { kind: keyof typeof IMAGES; name: string; network: string; runId: string | null; alias?: string }): string[] {
  const s = IMAGES[o.kind];
  // The shared Mongo has no run: a cleanup after one dead run must not take it.
  const owner = o.runId ? [`${RUN_LABEL}=${o.runId}`] : [];
  return [
    "run", "-d", "--rm",
    "--name", o.name,
    "--network", o.network,
    ...(o.alias ? ["--network-alias", o.alias] : []),
    ...owner.flatMap((l) => ["--label", l]),
    "--label", SERVICE_ROLE,
    "--label", INSTANCE_LABEL,
    "--user", s.user,
    // An agent talks to these, so they get as little as a database needs.
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", s.pids,
    "--memory", o.runId ? s.memory : SHARED_MEMORY,
    // Same as memory: no swap on top of the cap.
    "--memory-swap", o.runId ? s.memory : SHARED_MEMORY,
    "--cpus", s.cpus,
    // Mongo keeps a file open per collection and index. Docker's default of
    // 1024 runs out once a test suite makes a few databases, and Mongo exits.
    ...(s.files ? ["--ulimit", `nofile=${s.files}:${s.files}`] : []),
    // The images declare these as volumes. Named here so they carry the run's
    // label: a volume a crash left behind can then be found and removed.
    ...s.data.flatMap((dst) => ["--mount", `type=volume,dst=${dst},${[...owner, INSTANCE_LABEL].map((l) => `volume-label=${l}`).join(",")}`]),
    s.image,
    ...s.args,
  ];
}

/**
 * Starts the run's databases. With `network` (the run's gateway network, see
 * egress.mts) they join that one and its owner removes it; without, they get
 * an open network of their own.
 */
export async function startServices(issueId: string, network?: string): Promise<RunServices> {
  const n = serviceNames(issueId);
  const net = network ?? n.network;

  const shared = config.services.mongo && config.services.sharedMongo;

  const stop = async () => {
    if (shared) leaveSharedMongo(net);
    // -v: the data volumes go with the containers.
    await docker(["rm", "-f", "-v", n.mongo, n.redis]).catch(() => {});
    if (!network) await docker(["network", "rm", n.network]).catch(() => {});
  };

  // Leftovers from a crashed run with the same id would block the names.
  await stop();
  // A user network (not --internal): without a gateway the sandbox needs
  // internet for the model API, and Docker cannot mix the default bridge with
  // a user network. No ports are published, so nothing outside reaches the data.
  if (!network) await docker(["network", "create", "--label", `${RUN_LABEL}=${issueId}`, "--label", SERVICE_ROLE, "--label", INSTANCE_LABEL, n.network]);
  try {
    // The run's old Mongo name stays as the alias, so the address does not change.
    if (shared) joinSharedMongo(net, n.mongo, sharedDbName(issueId));
    else if (config.services.mongo) await docker(serviceRunArgs({ kind: "mongo", name: n.mongo, network: net, runId: issueId }));
    if (config.services.redis) await docker(serviceRunArgs({ kind: "redis", name: n.redis, network: net, runId: issueId }));
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    network: net,
    env: {
      ...(config.services.mongo ? { AGENT_MONGO_URI: `mongodb://${n.mongo}:27017/${shared ? sharedDbName(issueId) : "agent"}` } : {}),
      ...(config.services.redis ? { AGENT_REDIS_URL: `redis://${n.redis}:6379` } : {}),
      // For apps with a dev only door (say, reading login codes) that wants a
      // shared secret. New for every run.
      AGENT_RUN_SECRET: randomBytes(16).toString("hex"),
      ...config.services.env,
    },
    stop,
  };
}

// Same cleanup, synchronous and by name, for signal handlers: it also catches
// containers a SIGTERM interrupted halfway through startServices. Pass
// `sharedNetwork` when the services sit on the gateway's network, which
// stopEgressSync removes.
export function stopServicesSync(issueId: string, sharedNetwork = false) {
  const n = serviceNames(issueId);
  const run = (args: string[]) => {
    try {
      execFileSync("docker", args, { stdio: "ignore", timeout: 30_000 });
    } catch {
      // Already gone.
    }
  };
  if (config.services.mongo && config.services.sharedMongo) {
    // The gateway's inner network when there is one (see egress.mts).
    const nets = quiet(["inspect", "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", sharedMongoName()]) ?? "";
    const mine = nets.split(/\s+/).filter((net) => net === n.network || net.startsWith(`${n.network}-`));
    for (const net of mine) leaveSharedMongo(net);
  }
  run(["rm", "-f", "-v", n.mongo, n.redis]);
  if (sharedNetwork) return;
  // The sandbox container is still attached here (Sandcastle removes it only
  // after this handler), and Docker refuses to remove a network in use.
  let attached: string[] = [];
  try {
    attached = execFileSync("docker", ["network", "inspect", n.network, "--format", "{{range .Containers}}{{.Name}} {{end}}"], {
      encoding: "utf8",
      timeout: 30_000,
    })
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    // No such network.
    return;
  }
  for (const c of attached) run(["network", "disconnect", "-f", n.network, c]);
  run(["network", "rm", n.network]);
}
