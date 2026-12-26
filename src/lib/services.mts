// Private databases per run (as the config asks for), on a Docker network only that run's
// sandbox joins. The walkthrough boots the real app against them, so an
// agent never touches stage or production data.

import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { config } from "../config.mjs";

const exec = promisify(execFile);

export interface RunServices {
  network: string;
  env: Record<string, string>;
  stop: () => Promise<void>;
}

const docker = (args: string[]) => exec("docker", args, { timeout: 120_000 });

export async function startServices(issueId: string): Promise<RunServices> {
  const name = `sc-${issueId.toLowerCase()}`;
  const mongo = `${name}-mongo`;
  const redis = `${name}-redis`;

  const stop = async () => {
    await docker(["rm", "-f", mongo, redis]).catch(() => {});
    await docker(["network", "rm", name]).catch(() => {});
  };

  // Leftovers from a crashed run with the same id would block the names.
  await stop();
  // A user network (not --internal): the sandbox needs internet for the model
  // API and Docker cannot mix the default bridge with a user network. No
  // ports are published, so nothing outside this network reaches the data.
  await docker(["network", "create", name]);
  try {
    if (config.services.mongo) await docker([
      "run", "-d", "--rm", "--name", mongo, "--network", name,
      "--memory", "1g", "--cpus", "1", "mongo:7", "--quiet",
    ]);
    if (config.services.redis) await docker([
      "run", "-d", "--rm", "--name", redis, "--network", name,
      "--memory", "256m", "--cpus", "0.5", "redis:7-alpine",
    ]);
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    network: name,
    env: {
      ...(config.services.mongo ? { AGENT_MONGO_URI: `mongodb://${mongo}:27017/agent` } : {}),
      ...(config.services.redis ? { AGENT_REDIS_URL: `redis://${redis}:6379` } : {}),
      // For apps with a dev only door (say, reading login codes) that wants a
      // shared secret. New for every run.
      AGENT_RUN_SECRET: randomBytes(16).toString("hex"),
      ...config.services.env,
    },
    stop,
  };
}

// Same cleanup, synchronous and by name, for signal handlers: it also catches
// containers a SIGTERM interrupted halfway through startServices.
export function stopServicesSync(issueId: string) {
  const name = `sc-${issueId.toLowerCase()}`;
  const run = (args: string[]) => {
    try {
      execFileSync("docker", args, { stdio: "ignore", timeout: 30_000 });
    } catch {
      // Already gone.
    }
  };
  run(["rm", "-f", `${name}-mongo`, `${name}-redis`]);
  // The sandbox container is still attached here (Sandcastle removes it only
  // after this handler), and Docker refuses to remove a network in use.
  let attached: string[] = [];
  try {
    attached = execFileSync("docker", ["network", "inspect", name, "--format", "{{range .Containers}}{{.Name}} {{end}}"], {
      encoding: "utf8",
      timeout: 30_000,
    })
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return;
  }
  for (const c of attached) run(["network", "disconnect", "-f", name, c]);
  run(["network", "rm", name]);
}
