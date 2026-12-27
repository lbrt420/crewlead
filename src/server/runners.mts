/**
 * Dev servers, watchers and emulators running on this machine, one entry per
 * thing the owner started, however many processes it is made of. Looking is
 * free; stopRunners is only reached through the owner's OK in a chat.
 *
 * Full command lines never leave this file: they can hold tokens.
 */
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import path from "node:path";
import { errorCode, errorText } from "../lib/guards.mts";
import { readSetupProblems, type PhoneSettings } from "../lib/phone.mts";
import { readQueueSync } from "../lib/phone-queue.mts";
import type { PhoneStatus, Runner, RunnerGuard, RunnerList, StopOutcome } from "../types.mts";

/** A process of this user, as /proc describes it. */
export interface Proc {
  pid: number;
  ppid: number;
  // Start time in clock ticks since boot, as text: with the pid it names one program for good.
  ticks: string;
  startedAt: string;
  argv: string[];
}

/** What a command is, in the owner's words. */
interface Described {
  kind: string;
  label: string;
  detail?: string;
}

/** A runner before it has an id: the topmost process and everything under it. */
interface Grouped extends Described {
  pid: number;
  startedAt: string;
  pids: number[];
}

interface Identified extends Grouped {
  id: string;
  guard: RunnerGuard;
}

export interface RunnerOptions {
  agentAvd?: string | null;
  self?: number;
  /** The agent phone, when the config has one: its settings and <dataDir>/phone. */
  phone?: { settings: PhoneSettings; dir: string } | null;
}

// Linux reports process start times in these ticks on every common platform.
const TICKS_PER_SECOND = 100;
// Above this the system hands out ports by itself: debuggers, tool internals.
const FIRST_EPHEMERAL_PORT = 32768;
const STOP_WAIT_MS = 8000;

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const TOOLS = new Set([
  "next", "vite", "tsx", "ts-node", "nodemon", "nest", "astro", "nuxt", "remix", "webpack", "turbo", "concurrently",
  "jest", "vitest", "playwright", "expo", "storybook", "wrangler", "uvicorn", "gunicorn", "flask", "rails", "air",
]);
const INTERPRETERS = new Set(["node", "bun", "deno", "python", "ruby", "php"]);
// Helpers that editors and agents start for themselves.
const HELPER = /(^|[^a-z])mcp([^a-z]|$)|modelcontextprotocol|language-?server|tsserver|eslint_d|copilot/i;
// Interpreter flags that own the next word.
const VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--env-file-if-exists", "--max-old-space-size", "-C", "--conditions", "--title", "-W", "-X"]);
const INLINE_CODE = new Set(["-e", "--eval", "-p", "--print", "-c"]);

const base = (s: string | undefined) => path.basename(s ?? "").replace(/\.(js|mjs|cjs|exe)$/, "");
const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ");
const helper: Described = { kind: "helper", label: "" };

// Words after a command can be passwords or connection strings, so only known
// verbs and script files are ever shown.
const VERB = /^(dev|start|serve|server|run|build|watch|test|preview|up)$/;
const SCRIPT = /^[\w./@-]{1,80}\.(m?[jt]sx?|c[jt]s|py|rb|php)$/;
const isScript = (arg: string | undefined): arg is string => arg !== undefined && SCRIPT.test(arg) && !arg.startsWith("-");
const scriptName = (arg: string) => (path.isAbsolute(arg) ? path.basename(arg) : arg);
const shown = (arg: string | undefined) => (arg !== undefined && VERB.test(arg) ? arg : isScript(arg) ? scriptName(arg) : "");
const plainName = (arg: string | undefined) => (arg !== undefined && /^[\w.:@/-]{1,60}$/.test(arg) && !arg.startsWith("-") && !arg.includes("://") ? arg : "");

function packageCommand(name: string, rest: string[]): Described | null {
  // Skips global flags such as --prefix <dir>.
  const at = rest.findIndex((a) => ["run", "start", "exec", "test", "dev", "x"].includes(a));
  if (at < 0) return null;
  const [verb, first, second] = rest.slice(at);
  if (verb === "exec" || verb === "x") return runPackage(join(name, verb), rest.slice(at + 1));
  if (verb !== "run") return { kind: "server", label: join(name, verb) };
  if (first?.startsWith("-") && isScript(second)) return { kind: "script", label: join(name, verb, scriptName(second)) };
  return { kind: "server", label: join(name, verb, plainName(first)) };
}

function runPackage(command: string, words: string[]): Described {
  const rest = words.filter((w, i) => !(["-y", "--yes", "--"].includes(w) && words.slice(0, i).every((b) => b.startsWith("-"))));
  const name = plainName(rest[0]);
  if (HELPER.test(name)) return helper;
  return { kind: "server", label: join(command, name, name && TOOLS.has(name.replace(/@[^/]*$/, "")) ? shown(rest[1]) : "") };
}

/** What a command is, in the words the owner would type, or null. */
export function describe(argv: string[]): Described | null {
  // npm rewrites its own title into one string.
  const args = (argv.length === 1 || /^(npm|pnpm|yarn) /.test(argv[0] ?? "") ? argv.join(" ").split(/\s+/) : argv).filter(Boolean);
  if (!args.length) return null;
  let name = base(args[0]).replace(/^python[\d.]+$/, "python");
  let rest = args.slice(1);

  if (/^qemu-system/.test(name) || (name === "emulator" && rest.includes("-avd"))) {
    const avd = rest.includes("-avd") ? plainName(rest[rest.indexOf("-avd") + 1]) : "";
    return { kind: "emulator", label: "Android emulator", detail: avd.replaceAll("_", " ") };
  }
  if (/^dart/.test(name)) {
    const at = rest.findIndex((a) => /flutter_tools\.snapshot$/.test(a));
    if (at < 0) return null;
    return ["run", "test", "drive", "attach"].includes(rest[at + 1]) ? { kind: "app", label: `flutter ${rest[at + 1]}` } : null;
  }
  if (name === "docker" || name === "docker-compose") {
    const words = name === "docker" ? (rest[0] === "compose" ? rest.slice(1) : []) : rest;
    const verb = words.find((a) => a === "up" || a === "watch");
    return verb ? { kind: "server", label: join("docker compose", verb) } : null;
  }
  if (name === "cargo" || name === "go") return ["run", "watch"].includes(rest[0]) ? { kind: "server", label: join(name, rest[0]) } : null;

  if (INTERPRETERS.has(name) && !(name === "bun" && ["run", "dev", "start", "test", "x"].includes(rest[0]))) {
    let at = 0;
    while (rest[at]?.startsWith("-")) {
      if (INLINE_CODE.has(rest[at])) return null;
      if (name === "python" && rest[at] === "-m") {
        return HELPER.test(rest[at + 1]) ? helper : { kind: "server", label: join("python -m", plainName(rest[at + 1])) };
      }
      at += VALUE_FLAGS.has(rest[at]) ? 2 : 1;
    }
    if (rest[at] === undefined) return null;
    const script = base(rest[at]).replace(/^(npm|npx|pnpm|yarn)(-cli|-[\d.]+)$/, "$1");
    if (HELPER.test(script)) return helper;
    if (script === "npx" || PACKAGE_MANAGERS.has(script) || TOOLS.has(script)) {
      name = script;
      rest = rest.slice(at + 1);
    } else {
      return isScript(rest[at]) ? { kind: "script", label: join(name, scriptName(rest[at])) } : null;
    }
  }
  if (HELPER.test(name)) return helper;
  if (name === "npx" || name === "bunx") return runPackage(name, rest);
  if (PACKAGE_MANAGERS.has(name)) return packageCommand(name, rest);
  if (TOOLS.has(name)) return { kind: "server", label: join(name, shown(rest[0])) };
  return null;
}

/**
 * Processes to runners. A runner is the topmost known command of a chain, so
 * `npm run dev` is one entry and not also the shell, next and its workers.
 */
export function groupRunners(procs: Proc[]): Grouped[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const known = new Map<number, Described>();
  for (const p of procs) {
    const what = describe(p.argv);
    if (what) known.set(p.pid, what);
  }
  const rootOf = new Map<number, number | null>();
  const root = (pid: number): number | null => {
    const seen = rootOf.get(pid);
    if (seen !== undefined) return seen;
    // Guards against a loop when a pid is reused while we read.
    rootOf.set(pid, null);
    const p = byPid.get(pid);
    let found: number | null = null;
    if (p) {
      const parent = byPid.get(p.ppid);
      found = parent ? root(parent.pid) : null;
      // An emulator outlives the command that opened it, so it stands alone.
      if (known.get(pid)?.kind === "emulator" || (found === null && known.has(pid))) found = pid;
    }
    rootOf.set(pid, found);
    return found;
  };
  const runners = new Map<number, Grouped>();
  for (const p of procs) {
    const top = root(p.pid);
    if (top === null) continue;
    let runner = runners.get(top);
    if (!runner) {
      const r = byPid.get(top);
      const what = known.get(top);
      // A root is always a known command of a process in the list.
      if (!r || !what) continue;
      runner = { pid: top, ...what, startedAt: r.startedAt, pids: [] };
      runners.set(top, runner);
    }
    runner.pids.push(p.pid);
  }
  return [...runners.values()].filter((r) => r.kind !== "helper");
}

/** Listening ports by socket inode, from the text of /proc/net/tcp{,6}. */
export function listeningPorts(text: string): Map<string, number> {
  const ports = new Map<string, number>();
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[3] === "0A") ports.set(f[9], Number.parseInt(f[1].split(":").at(-1) ?? "", 16));
  }
  return ports;
}

/** Folder name, path inside it and branch of the git checkout around `dir`. */
export async function checkoutOf(dir: string): Promise<{ folder: string; inside: string; branch: string | null } | null> {
  for (let at = dir; at; at = path.dirname(at)) {
    const dotGit = path.join(at, ".git");
    const info = await stat(dotGit).catch(() => null);
    if (info) {
      let gitDir = dotGit;
      if (info.isFile()) {
        const link = (await readFile(dotGit, "utf8").catch(() => "")).match(/^gitdir: (.+)$/m)?.[1];
        gitDir = link ? path.resolve(at, link) : dotGit;
      }
      const head = (await readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => "")).trim();
      return { folder: path.basename(at), inside: path.relative(at, dir), branch: head.match(/^ref: refs\/heads\/(.+)$/)?.[1] ?? null };
    }
    if (at === path.dirname(at)) break;
  }
  return null;
}

async function readProcesses(): Promise<Proc[]> {
  const uid = process.getuid?.();
  const boot = Number((await readFile("/proc/stat", "utf8")).match(/^btime (\d+)$/m)?.[1]);
  const pids = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const all = await Promise.all(
    pids.map(async (pid): Promise<Proc | null> => {
      try {
        const dir = `/proc/${pid}`;
        if ((await stat(dir)).uid !== uid) return null;
        const [line, cmd] = await Promise.all([readFile(`${dir}/stat`, "utf8"), readFile(`${dir}/cmdline`, "utf8")]);
        // The name in brackets may hold spaces, so fields count from the last one.
        const f = line.slice(line.lastIndexOf(")") + 2).split(" ");
        if (f[0] === "Z") return null;
        return {
          pid: Number(pid),
          ppid: Number(f[1]),
          ticks: f[19],
          startedAt: new Date((boot + Number(f[19]) / TICKS_PER_SECOND) * 1000).toISOString(),
          argv: cmd.replace(/\0+$/, "").split("\0"),
        };
      } catch {
        return null; // Ended while we looked.
      }
    }),
  );
  return all.filter((p) => p !== null);
}

async function portsOf(pids: number[], listening: Map<string, number>): Promise<number[]> {
  const found = new Set<number>();
  await Promise.all(
    pids.map(async (pid) => {
      const fds = await readdir(`/proc/${pid}/fd`).catch((): string[] => []);
      for (const fd of fds) {
        const inode = (await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")).match(/^socket:\[(\d+)\]$/)?.[1];
        const port = inode === undefined ? undefined : listening.get(inode);
        if (port && port < FIRST_EPHEMERAL_PORT) found.add(port);
      }
    }),
  );
  return [...found].sort((a, b) => a - b);
}

// Told from the command and not from the run's state: a run still pushes, opens
// its PR and cleans up after it is marked done, and starts before it has a pid.
const isAgentRun = ({ argv }: Pick<Proc, "argv">) => argv.some((a) => /(^|\/)src\/main\.mts$/.test(a)) || /^npm run agent( |$)/.test(argv.join(" "));

/**
 * Runners with an id and a guard: why it is never stopped from a chat. It is
 * this portal, or agents work in it (their run has its own Stop, which also
 * cleans up). The agents' phone is started apart from the run that uses it, so
 * it is guarded while any run is alive.
 */
export function identify(procs: Proc[], { agentAvd = null, self = process.pid }: RunnerOptions = {}): Identified[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const agentsAtWork = procs.some(isAgentRun);
  const guardOf = ({ kind, detail, pids }: Grouped): RunnerGuard => {
    if (pids.includes(self)) return "portal";
    if (pids.some((pid) => isAgentRun(byPid.get(pid) ?? { argv: [] }))) return "agents";
    return agentsAtWork && agentAvd && kind === "emulator" && detail === agentAvd.replaceAll("_", " ") ? "agents" : null;
  };
  // Pid plus raw start time: a reused pid is never mistaken for the old
  // program, and unlike the clock time it does not shift when the clock is set.
  return groupRunners(procs).map((r) => ({ ...r, id: `${r.pid}-${byPid.get(r.pid)?.ticks}`, guard: guardOf(r) }));
}

async function scan(options?: RunnerOptions): Promise<Runner[]> {
  const runners = identify(await readProcesses(), options);
  const tcp = await Promise.all(["/proc/net/tcp", "/proc/net/tcp6"].map((f) => readFile(f, "utf8").catch(() => "")));
  const listening = new Map(tcp.flatMap((t) => [...listeningPorts(t)]));
  const full = await Promise.all(
    runners.map(async ({ id, guard, pid, pids, kind, label, detail, startedAt }): Promise<Runner | null> => {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
      const checkout = kind === "emulator" || !cwd ? null : await checkoutOf(cwd);
      // Tools outside any project are not the owner's dev work.
      if (kind !== "emulator" && !checkout) return null;
      return { id, guard, kind, label, detail: detail ?? "", ...checkout, startedAt, ports: kind === "emulator" ? [] : await portsOf(pids, listening) };
    }),
  );
  return full.filter((r) => r !== null).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// Checking the setup starts a program, so the answer is kept for a moment.
const SETUP_FOR_MS = 30_000;
let setup: { at: number; problems: Promise<string[]> } | null = null;

/**
 * The one agent phone: which run has it, which runs wait for it, and whether
 * it is set up. Only looks: the line itself belongs to the runs.
 */
export async function phoneStatus(phone: NonNullable<RunnerOptions["phone"]>, now = Date.now()): Promise<PhoneStatus> {
  if (!setup || now - setup.at > SETUP_FOR_MS) setup = { at: now, problems: readSetupProblems(phone.settings).catch((err) => [errorText(err)]) };
  const problems = await setup.problems;
  const line = readQueueSync(path.join(phone.dir, "queue"));
  const entry = (t: { runId: string; at: string }) => ({ runId: t.runId, since: t.at });
  return {
    avd: phone.settings.avd,
    isolated: phone.settings.isolation === "netns",
    ready: problems.length === 0,
    problems,
    holder: line.holder ? entry(line.holder) : null,
    waiting: line.waiting.map(entry),
  };
}

let pending: Promise<Runner[]> | null = null;

/** { supported, runners, phone }. Several open pages share one look at the system. */
export async function listRunners(options?: RunnerOptions): Promise<RunnerList> {
  if (process.platform !== "linux") return { supported: false, runners: [] };
  pending ??= scan(options).finally(() => (pending = null));
  const phone = options?.phone ? await phoneStatus(options.phone).catch(() => null) : null;
  return { supported: true, runners: await pending, phone };
}

async function stillRuns({ pid, ticks }: Pick<Proc, "pid" | "ticks">): Promise<boolean> {
  const line = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  const f = line.slice(line.lastIndexOf(")") + 2).split(" ");
  return f[19] === ticks && f[0] !== "Z";
}

/**
 * Asks the given runners to end, with everything they started. Never forces:
 * a program that ignores it may be saving something. Returns, per id:
 * stopped, gone (ended before), still_running, portal or agents.
 */
export async function stopRunners(ids: string[], options?: RunnerOptions): Promise<Record<string, StopOutcome>> {
  const procs = await readProcesses();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const found = new Map(identify(procs, options).map((r) => [r.id, r]));
  const outcome: Record<string, StopOutcome> = {};
  const asked: [string, Proc[]][] = [];
  for (const id of ids) {
    const runner = found.get(id);
    if (!runner || runner.guard) {
      outcome[id] = runner?.guard ?? "gone";
      continue;
    }
    for (const pid of runner.pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (err) {
        if (errorCode(err) !== "ESRCH") console.error(`stop ${pid}: ${errorText(err)}`);
      }
    }
    asked.push([id, runner.pids.flatMap((pid) => byPid.get(pid) ?? [])]);
  }
  const deadline = Date.now() + STOP_WAIT_MS;
  await Promise.all(
    asked.map(async ([id, members]) => {
      for (;;) {
        const alive = (await Promise.all(members.map(stillRuns))).some(Boolean);
        if (!alive || Date.now() > deadline) return void (outcome[id] = alive ? "still_running" : "stopped");
        await new Promise((r) => setTimeout(r, 150));
      }
    }),
  );
  return outcome;
}
