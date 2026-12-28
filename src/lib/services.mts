// Private databases per run (as the config asks for), on a Docker network only that run's
// sandbox joins. The walkthrough boots the real app against them, so an
// agent never touches stage or production data.

import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { config } from "../config.mts";
import { INSTANCE_LABEL, RUN_LABEL, roleLabel, runName } from "./labels.mts";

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

/** The `docker run` arguments of one service. Pure, so tests can read them. */
export function serviceRunArgs(o: { kind: keyof typeof IMAGES; name: string; network: string; runId: string }): string[] {
  const s = IMAGES[o.kind];
  const run = `${RUN_LABEL}=${o.runId}`;
  return [
    "run", "-d", "--rm",
    "--name", o.name,
    "--network", o.network,
    "--label", run,
    "--label", SERVICE_ROLE,
    "--label", INSTANCE_LABEL,
    "--user", s.user,
    // An agent talks to these, so they get as little as a database needs.
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", s.pids,
    "--memory", s.memory,
    // Same as memory: no swap on top of the cap.
    "--memory-swap", s.memory,
    "--cpus", s.cpus,
    // Mongo keeps a file open per collection and index. Docker's default of
    // 1024 runs out once a test suite makes a few databases, and Mongo exits.
    ...(s.files ? ["--ulimit", `nofile=${s.files}:${s.files}`] : []),
    // The images declare these as volumes. Named here so they carry the run's
    // label: a volume a crash left behind can then be found and removed.
    ...s.data.flatMap((dst) => ["--mount", `type=volume,dst=${dst},volume-label=${run},volume-label=${INSTANCE_LABEL}`]),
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

  const stop = async () => {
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
    if (config.services.mongo) await docker(serviceRunArgs({ kind: "mongo", name: n.mongo, network: net, runId: issueId }));
    if (config.services.redis) await docker(serviceRunArgs({ kind: "redis", name: n.redis, network: net, runId: issueId }));
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    network: net,
    env: {
      ...(config.services.mongo ? { AGENT_MONGO_URI: `mongodb://${n.mongo}:27017/agent` } : {}),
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
