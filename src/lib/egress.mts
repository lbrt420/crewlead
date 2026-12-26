// The only way out of a run's sandbox. The sandbox and its services sit on a
// Docker network made with --internal, which has no route to the internet, the
// LAN or a VPN. One small gateway container (gateway/gateway.mjs) is on that
// network and on a second one with internet. It is a forward proxy with a host
// allow list, and it relays the Claude API: the sandbox holds a secret that
// only works for this run, the real credential lives in the gateway alone.

import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { config, dataDir, sandboxEnv, toolDir } from "../config.mts";
import { INSTANCE_LABEL, RUN_LABEL, roleLabel, runName } from "./labels.mts";

const exec = promisify(execFile);
const docker = (args: string[], timeout = 120_000) => exec("docker", args, { timeout });

const ROLE_LABEL = roleLabel("egress");
const PROXY_PORT = 3128;
const API_PORT = 8080;
const READY_TIMEOUT_MS = 20_000;

// Inside the gateway container.
const SCRIPT_AT = "/gateway/gateway.mjs";
const SECRET_AT = "/run/gateway";
const LOG_AT = "/var/log/gateway";
const LOG_NAME = "denied.jsonl";

// Every variable that can carry a Claude credential. None of them may reach
// the sandbox from sandbox.env once the gateway holds the real one.
const CREDENTIAL_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

// How the sandbox's Claude Code presents the run secret to the gateway. With
// ANTHROPIC_AUTH_TOKEN it behaves as the docs describe for an LLM gateway and
// sends the secret as a bearer token. The gateway also takes the secret from a
// client that believes it holds a login (CLAUDE_CODE_OAUTH_TOKEN), should a
// subscription only work that way: change this one name to try it.
const CLIENT_SECRET_VAR = "ANTHROPIC_AUTH_TOKEN";

export type CredentialKind = "oauth" | "apiKey";

export interface EgressOptions {
  /** Hosts the sandbox reaches directly on its own network (say its database), added to NO_PROXY. */
  noProxy?: string[];
  /** The hosts this gateway lets through. Default: "sandbox.egress.allow". */
  allow?: string[];
  /** The real credential. Default: read from sandbox.env by the configured kind. */
  credential?: string;
  /** Where the secret and log folders go. Default: <dataDir>/egress/<run>. */
  dir?: string;
  /** Prefix of the Docker names. Default "sc-", like the run's services. */
  namePrefix?: string;
  /**
   * Whether this computer keeps an address on the internal network. The device
   * bridge and the host browser need it. A run without them should pass false:
   * then nothing that listens on this computer can be reached from the sandbox.
   * Needs Docker 28 or newer. Default true.
   */
  hostAccess?: boolean;
}

export interface RunEgress {
  /** The internal network. The sandbox and the run's services join this one and no other. */
  network: string;
  /** For the sandbox container: where the gateway is, and the run secret. */
  env: Record<string, string>;
  /** The forward proxy alone, for a container that must not talk to the model API. */
  proxy: { host: string; port: number };
  /** The host's own address on the internal network; the device bridge listens there. Null without hostAccess. */
  hostAddress: string | null;
  /** One JSON line per target the sandbox was refused. Stays after the run. */
  deniedLog: string;
  cleanup: () => Promise<void>;
}

export const egressEnabled = (): boolean => config.sandbox.egress.enabled !== false;

/** sandbox.env without anything that is a Claude credential. */
export function withoutCredentials(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !CREDENTIAL_VARS.includes(key)));
}

function names(runId: string, prefix = "sc-") {
  // The id ends up in Docker names and in a folder name.
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(runId)) throw new Error(`"${runId}" is not a usable run id`);
  const id = runId.toLowerCase();
  const base = runName(prefix, id);
  return { id, inner: `${base}-inner`, outer: `${base}-outer`, gateway: `${base}-gateway` };
}

const folders = (id: string, dir?: string) => {
  const base = dir ?? path.join(dataDir, "egress", id);
  return { base, secret: path.join(base, "secret"), log: path.join(base, "log") };
};

function realCredential(kind: CredentialKind): string {
  const name = kind === "apiKey" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";
  const value = sandboxEnv()[name];
  if (!value) {
    throw new Error(
      `sandbox.env has no ${name}, which "sandbox.egress.credential": "${kind}" needs. ` +
        `Add it, or set the other kind in config.json.`,
    );
  }
  return value;
}

const bind = (from: string, to: string, readonly: boolean) => {
  // --mount splits on commas.
  if (from.includes(",")) throw new Error(`A folder with a comma in its name cannot be mounted: ${from}`);
  return ["--mount", `type=bind,src=${from},dst=${to}${readonly ? ",readonly" : ""}`];
};

/** The `docker create` arguments of the gateway. No secret is ever part of them. */
export function gatewayCreateArgs(o: {
  name: string;
  runId: string;
  network: string;
  image: string;
  script: string;
  secretDir: string;
  logDir: string;
  user: string;
}): string[] {
  return [
    "create",
    "--name", o.name,
    "--label", `${RUN_LABEL}=${o.runId}`,
    "--label", ROLE_LABEL,
    "--label", INSTANCE_LABEL,
    "--network", o.network,
    "--user", o.user,
    // It parses what an agent sends, so it gets as little as a container can have.
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--memory", "256m",
    "--memory-swap", "256m",
    "--cpus", "1",
    "--pids-limit", "128",
    ...bind(o.script, SCRIPT_AT, true),
    ...bind(o.secretDir, SECRET_AT, true),
    ...bind(o.logDir, LOG_AT, false),
    "--entrypoint", "node",
    o.image,
    SCRIPT_AT,
    `${SECRET_AT}/config.json`,
  ];
}

/** The proxy variables most tools read, in both spellings. */
function proxyEnv(proxy: { host: string; port: number }, direct: (string | null)[]) {
  const url = `http://${proxy.host}:${proxy.port}`;
  const none = ["localhost", "127.0.0.1", "::1", ...direct].filter(Boolean).join(",");
  return { HTTPS_PROXY: url, HTTP_PROXY: url, NO_PROXY: none, https_proxy: url, http_proxy: url, no_proxy: none };
}

/** What the sandbox container gets. The only secret in it dies with the run. */
export function sandboxEgressEnv(o: { gatewayIp: string; hostAddress: string | null; secret: string; noProxy?: string[] }) {
  return {
    // The gateway and the host bridge are reached directly: the proxy refuses
    // addresses, and a request to it for itself would loop.
    ...proxyEnv({ host: o.gatewayIp, port: PROXY_PORT }, [o.gatewayIp, o.hostAddress, ...(o.noProxy ?? [])]),
    ANTHROPIC_BASE_URL: `http://${o.gatewayIp}:${API_PORT}`,
    [CLIENT_SECRET_VAR]: o.secret,
    // Update checks, telemetry and the like go around the relay and would only
    // fill the denied log.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

async function removeAll(n: ReturnType<typeof names>, secretDir: string) {
  // First, and not after slow docker calls: if this process is killed half
  // way, the real credential must already be off the disk.
  await rm(secretDir, { recursive: true, force: true }).catch(() => {});
  // -v: the image may declare volumes, and anonymous ones would pile up.
  await docker(["rm", "-f", "-v", n.gateway]).catch(() => {});
  // A container a crashed run left attached would keep the network, and the
  // next run with this id could not make its own.
  const attached = await docker(["network", "inspect", n.inner, "--format", "{{range .Containers}}{{.Name}} {{end}}"]).then(
    (r) => r.stdout.split(/\s+/).filter(Boolean),
    () => [] as string[],
  );
  for (const c of attached) await docker(["network", "disconnect", "-f", n.inner, c]).catch(() => {});
  await docker(["network", "rm", n.outer]).catch(() => {});
  await docker(["network", "rm", n.inner]).catch(() => {});
}

async function waitUntilReady(gateway: string, gatewayIp: string) {
  // Asked from inside the container, so it does not depend on how this host
  // routes to an internal network.
  const probe =
    `fetch("http://${gatewayIp}:${API_PORT}/healthz",{signal:AbortSignal.timeout(2000)})` +
    `.then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`;
  const until = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (await docker(["exec", gateway, "node", "-e", probe], 10_000).then(() => true, () => false)) return;
    if (Date.now() > until) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  // Its output never holds a secret: one start line, or the reason it stopped.
  const logs = await docker(["logs", "--tail", "20", gateway]).then((r) => `${r.stdout}${r.stderr}`.trim(), () => "");
  throw new Error(`The egress gateway did not start.${logs ? ` It said: ${logs}` : ""}`);
}

/**
 * Makes the run's two networks and its gateway. Call it before the services
 * and the sandbox, and put both on `network`.
 */
export async function startEgress(runId: string, options: EgressOptions = {}): Promise<RunEgress> {
  const n = names(runId, options.namePrefix);
  const dir = folders(n.id, options.dir);
  const settings = config.sandbox.egress;
  const kind: CredentialKind = settings.credential;
  const credential = options.credential ?? realCredential(kind);
  const cleanup = () => removeAll(n, dir.secret);

  // Leftovers from a crashed run with the same id would block the names.
  await cleanup();
  try {
    await docker([
      "network", "create", "--internal",
      // Without it Docker still gives this computer an address on the network,
      // and the sandbox can reach whatever listens here on all addresses.
      ...(options.hostAccess === false ? ["-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated"] : []),
      "--label", `${RUN_LABEL}=${runId}`, "--label", ROLE_LABEL, "--label", INSTANCE_LABEL, n.inner,
    ]);
    await docker(["network", "create", "--label", `${RUN_LABEL}=${runId}`, "--label", ROLE_LABEL, "--label", INSTANCE_LABEL, n.outer]);
    const [subnet, gatewayAddress] = (
      await docker(["network", "inspect", n.inner, "-f", "{{(index .IPAM.Config 0).Subnet}} {{(index .IPAM.Config 0).Gateway}}"])
    ).stdout.trim().split(" ");
    const hostAddress = options.hostAccess === false ? null : (gatewayAddress ?? "");
    if (!/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(subnet ?? "") || (hostAddress !== null && !/^\d+\.\d+\.\d+\.\d+$/.test(hostAddress))) {
      throw new Error(`No IPv4 subnet for ${n.inner}`);
    }

    // Only this user may read the folder, and the gateway runs as this user.
    await mkdir(dir.secret, { recursive: true, mode: 0o700 });
    await mkdir(dir.log, { recursive: true, mode: 0o700 });
    const secret = randomBytes(32).toString("hex");
    // In a file, never in an argument or an environment value: those show in
    // the process list and in `docker inspect`.
    await writeFile(path.join(dir.secret, "credential"), `${credential}\n`, { mode: 0o600 });
    await writeFile(
      path.join(dir.secret, "config.json"),
      JSON.stringify({
        runId,
        secret,
        credentialKind: kind,
        credentialFile: `${SECRET_AT}/credential`,
        allow: options.allow ?? settings.allow,
        ports: [...new Set([80, 443, ...settings.ports])],
        logFile: `${LOG_AT}/${LOG_NAME}`,
        proxyPort: PROXY_PORT,
        apiPort: API_PORT,
        listenSubnet: subnet,
      }),
      { mode: 0o600 },
    );

    await docker(
      gatewayCreateArgs({
        name: n.gateway,
        runId,
        network: n.inner,
        image: settings.image,
        script: path.join(toolDir, "gateway", "gateway.mjs"),
        secretDir: dir.secret,
        logDir: dir.log,
        user: `${process.getuid!()}:${process.getgid!()}`,
      }),
      // The first run may have to pull the image.
      300_000,
    );
    // Attached before the start, so the gateway sees both sides from its first line.
    await docker(["network", "connect", n.outer, n.gateway]);
    await docker(["start", n.gateway]);
    const gatewayIp = (
      await docker(["inspect", n.gateway, "-f", `{{(index .NetworkSettings.Networks "${n.inner}").IPAddress}}`])
    ).stdout.trim();
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(gatewayIp)) throw new Error(`The egress gateway has no address on ${n.inner}`);
    await waitUntilReady(n.gateway, gatewayIp);

    return {
      network: n.inner,
      env: sandboxEgressEnv({ gatewayIp, hostAddress, secret, noProxy: options.noProxy }),
      proxy: { host: gatewayIp, port: PROXY_PORT },
      hostAddress,
      deniedLog: path.join(dir.log, LOG_NAME),
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

const quiet = (args: string[]) => {
  try {
    execFileSync("docker", args, { stdio: "ignore", timeout: 30_000 });
  } catch {
    // Already gone.
  }
};

// Same cleanup, synchronous and by name, for signal handlers.
export function stopEgressSync(runId: string, options: Pick<EgressOptions, "dir" | "namePrefix"> = {}) {
  const n = names(runId, options.namePrefix);
  // First: a forced kill during the docker calls must not leave the credential behind.
  rmSync(folders(n.id, options.dir).secret, { recursive: true, force: true });
  quiet(["rm", "-f", "-v", n.gateway]);
  // The sandbox is still attached here, and Docker refuses to remove a network in use.
  let attached: string[] = [];
  try {
    attached = execFileSync("docker", ["network", "inspect", n.inner, "--format", "{{range .Containers}}{{.Name}} {{end}}"], {
      encoding: "utf8",
      timeout: 30_000,
    })
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    // No such network.
  }
  for (const c of attached) quiet(["network", "disconnect", "-f", n.inner, c]);
  quiet(["network", "rm", n.outer]);
  quiet(["network", "rm", n.inner]);
}

// ---- The phone build's own way out.
//
// The build runs the branch's code too (Gradle, pub packages), and it needs
// hosts no agent shell should reach. So it gets a gateway and a network of its
// own, with its own allow list, and the sandbox is on neither.

const BUILD_PREFIX = "scb-";
const buildDir = (runId: string) => path.join(folders(names(runId).id).base, "build");

/** The build's gateway. It holds no real credential: a build never talks to the model API. */
export function startBuildEgress(runId: string, allow: string[]): Promise<RunEgress> {
  return startEgress(runId, {
    namePrefix: BUILD_PREFIX,
    dir: buildDir(runId),
    allow,
    // Nothing on this computer has business with a build.
    hostAccess: false,
    // The gateway wants a token to start. Nobody holds this gateway's run
    // secret, so its relay can never be used.
    credential: "none-the-build-has-no-model-access",
  });
}

export const stopBuildEgressSync = (runId: string) => stopEgressSync(runId, { namePrefix: BUILD_PREFIX, dir: buildDir(runId) });

/**
 * What the build container gets: the proxy, and nothing of the relay. Gradle
 * and the Android tools run on Java, which ignores the proxy variables and
 * wants its own.
 */
export function buildEgressEnv(proxy: { host: string; port: number }): Record<string, string> {
  const java = [
    `-Dhttp.proxyHost=${proxy.host}`, `-Dhttp.proxyPort=${proxy.port}`,
    `-Dhttps.proxyHost=${proxy.host}`, `-Dhttps.proxyPort=${proxy.port}`,
    "-Dhttp.nonProxyHosts=localhost|127.*|[::1]",
  ].join(" ");
  return { ...proxyEnv(proxy, []), JAVA_TOOL_OPTIONS: java };
}

/** The targets a run's sandbox was refused, oldest first. */
export async function readDenied(runId: string, dir?: string) {
  const file = path.join(folders(names(runId).id, dir).log, LOG_NAME);
  const text = await readFile(file, "utf8").catch(() => "");
  const out: { at: string; kind: string; host: string; port: number; reason: string }[] = [];
  for (const line of text.split("\n")) {
    try {
      if (line) out.push(JSON.parse(line));
    } catch {
      // A half written last line.
    }
  }
  return out;
}

/**
 * Removes gateways, networks and secret files that a crashed run left behind.
 * `keepRunIds` are the runs that are alive right now; theirs stay. So does
 * anything younger than `minAgeMs`: a run that started after the caller made
 * its list must not lose its gateway.
 */
export async function sweepEgress(keepRunIds: string[] = [], minAgeMs = 10 * 60_000) {
  const keep = new Set(keepRunIds.map((id) => id.toLowerCase()));
  const oldEnough = (created: string | number) => Date.now() - new Date(created).getTime() >= minAgeMs;
  const listed = async (args: string[], inspect: string[]) => {
    const names = (await docker(args).catch(() => ({ stdout: "" }))).stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([name, run]) => name && !keep.has((run ?? "").toLowerCase()))
      .map(([name]) => name);
    const old: string[] = [];
    for (const name of names) {
      // As JSON: a network's plain date ends in a zone name no parser here takes.
      const created = await docker([...inspect, name, "-f", "{{json .Created}}"]).then((r) => String(JSON.parse(r.stdout)), () => "");
      // No date means it is gone already, or too odd to judge: leave it.
      if (created && oldEnough(created)) old.push(name);
    }
    return old;
  };
  const format = `{{.Names}}\t{{.Label "${RUN_LABEL}"}}`;
  const containers = await listed(["ps", "-a", "--filter", `label=${ROLE_LABEL}`, "--filter", `label=${INSTANCE_LABEL}`, "--format", format], ["inspect"]);
  const networks = await listed(
    ["network", "ls", "--filter", `label=${ROLE_LABEL}`, "--filter", `label=${INSTANCE_LABEL}`, "--format", format.replace(".Names", ".Name")],
    ["network", "inspect"],
  );
  const removed = { containers: [] as string[], networks: [] as string[], inUse: [] as string[] };
  for (const c of containers) {
    if (await docker(["rm", "-f", "-v", c]).then(() => true, () => false)) removed.containers.push(c);
  }
  for (const net of networks) {
    // Fails while a sandbox of a dead run is still attached; that one is
    // somebody else's to remove, and the next sweep gets the network.
    if (await docker(["network", "rm", net]).then(() => true, () => false)) removed.networks.push(net);
    else removed.inUse.push(net);
  }
  const root = path.join(dataDir, "egress");
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root);
  } catch {
    // No run ever made one.
  }
  // The denied logs stay: they are what the dashboard shows after a run.
  for (const id of dirs) {
    // The run's own gateway, and the one of its phone build.
    for (const secret of [path.join(root, id, "secret"), path.join(root, id, "build", "secret")]) {
      const age = await stat(secret).then((s) => s.mtimeMs, () => null);
      if (!keep.has(id) && age !== null && oldEnough(age)) await rm(secret, { recursive: true, force: true });
    }
  }
  return removed;
}
