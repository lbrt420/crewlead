/**
 * Dev servers, watchers and emulators running on this machine, one entry per
 * thing the owner started, however many processes it is made of. Looking is
 * free; stopRunners is only reached through the owner's OK in a chat.
 *
 * Full command lines never leave this file: they can hold tokens.
 */
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import path from "node:path";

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

const base = (s) => path.basename(s ?? "").replace(/\.(js|mjs|cjs|exe)$/, "");
const join = (...parts) => parts.filter(Boolean).join(" ");
const helper = { kind: "helper", label: "" };

// Words after a command can be passwords or connection strings, so only known
// verbs and script files are ever shown.
const VERB = /^(dev|start|serve|server|run|build|watch|test|preview|up)$/;
const SCRIPT = /^[\w./@-]{1,80}\.(m?[jt]sx?|c[jt]s|py|rb|php)$/;
const isScript = (arg) => SCRIPT.test(arg ?? "") && !arg.startsWith("-");
const scriptName = (arg) => (path.isAbsolute(arg) ? path.basename(arg) : arg);
const shown = (arg) => (VERB.test(arg ?? "") ? arg : isScript(arg) ? scriptName(arg) : "");
const plainName = (arg) => (/^[\w.:@/-]{1,60}$/.test(arg ?? "") && !arg.startsWith("-") && !arg.includes("://") ? arg : "");

function packageCommand(name, rest) {
  // Skips global flags such as --prefix <dir>.
  const at = rest.findIndex((a) => ["run", "start", "exec", "test", "dev", "x"].includes(a));
  if (at < 0) return null;
  const [verb, first, second] = rest.slice(at);
  if (verb === "exec" || verb === "x") return runPackage(join(name, verb), rest.slice(at + 1));
  if (verb !== "run") return { kind: "server", label: join(name, verb) };
  if (first?.startsWith("-") && isScript(second)) return { kind: "script", label: join(name, verb, scriptName(second)) };
  return { kind: "server", label: join(name, verb, plainName(first)) };
}

function runPackage(command, words) {
  const rest = words.filter((w, i) => !(["-y", "--yes", "--"].includes(w) && words.slice(0, i).every((b) => b.startsWith("-"))));
  const name = plainName(rest[0]);
  if (HELPER.test(name)) return helper;
  return { kind: "server", label: join(command, name, name && TOOLS.has(name.replace(/@[^/]*$/, "")) ? shown(rest[1]) : "") };
}

/** What a command is, in the words the owner would type, or null. */
export function describe(argv) {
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
export function groupRunners(procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const known = new Map();
  for (const p of procs) {
    const what = describe(p.argv);
    if (what) known.set(p.pid, what);
  }
  const rootOf = new Map();
  const root = (pid) => {
    if (rootOf.has(pid)) return rootOf.get(pid);
    // Guards against a loop when a pid is reused while we read.
    rootOf.set(pid, null);
    const p = byPid.get(pid);
    let found = null;
    if (p) {
      const parent = byPid.get(p.ppid);
      found = parent ? root(parent.pid) : null;
      // An emulator outlives the command that opened it, so it stands alone.
      if (known.get(pid)?.kind === "emulator" || (found === null && known.has(pid))) found = pid;
    }
    rootOf.set(pid, found);
    return found;
  };
  const runners = new Map();
  for (const p of procs) {
    const top = root(p.pid);
    if (top === null) continue;
    if (!runners.has(top)) {
      const r = byPid.get(top);
      runners.set(top, { pid: top, ...known.get(top), startedAt: r.startedAt, pids: [] });
    }
    runners.get(top).pids.push(p.pid);
  }
  return [...runners.values()].filter((r) => r.kind !== "helper");
}

/** Listening ports by socket inode, from the text of /proc/net/tcp{,6}. */
export function listeningPorts(text) {
  const ports = new Map();
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[3] === "0A") ports.set(f[9], Number.parseInt(f[1].split(":").at(-1), 16));
  }
  return ports;
}

/** Folder name, path inside it and branch of the git checkout around `dir`. */
export async function checkoutOf(dir) {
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

async function readProcesses() {
  const uid = process.getuid();
  const boot = Number((await readFile("/proc/stat", "utf8")).match(/^btime (\d+)$/m)?.[1]);
  const pids = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const all = await Promise.all(
    pids.map(async (pid) => {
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
  return all.filter(Boolean);
}

async function portsOf(pids, listening) {
  const found = new Set();
  await Promise.all(
    pids.map(async (pid) => {
      const fds = await readdir(`/proc/${pid}/fd`).catch(() => []);
      for (const fd of fds) {
        const port = listening.get((await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")).match(/^socket:\[(\d+)\]$/)?.[1]);
        if (port && port < FIRST_EPHEMERAL_PORT) found.add(port);
      }
    }),
  );
  return [...found].sort((a, b) => a - b);
}

// Told from the command and not from the run's state: a run still pushes, opens
// its PR and cleans up after it is marked done, and starts before it has a pid.
const isAgentRun = ({ argv }) => argv.some((a) => /(^|\/)src\/main\.mts$/.test(a)) || /^npm run agent( |$)/.test(argv.join(" "));

/**
 * Runners with an id and a guard: why it is never stopped from a chat. It is
 * this portal, or agents work in it (their run has its own Stop, which also
 * cleans up). The agents' phone is started apart from the run that uses it, so
 * it is guarded while any run is alive.
 */
export function identify(procs, { agentAvd = null, self = process.pid } = {}) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const agentsAtWork = procs.some(isAgentRun);
  const guardOf = ({ kind, detail, pids }) => {
    if (pids.includes(self)) return "portal";
    if (pids.some((pid) => isAgentRun(byPid.get(pid)))) return "agents";
    return agentsAtWork && agentAvd && kind === "emulator" && detail === agentAvd.replaceAll("_", " ") ? "agents" : null;
  };
  // Pid plus raw start time: a reused pid is never mistaken for the old
  // program, and unlike the clock time it does not shift when the clock is set.
  return groupRunners(procs).map((r) => ({ ...r, id: `${r.pid}-${byPid.get(r.pid).ticks}`, guard: guardOf(r) }));
}

async function scan(options) {
  const runners = identify(await readProcesses(), options);
  const tcp = await Promise.all(["/proc/net/tcp", "/proc/net/tcp6"].map((f) => readFile(f, "utf8").catch(() => "")));
  const listening = new Map(tcp.flatMap((t) => [...listeningPorts(t)]));
  const full = await Promise.all(
    runners.map(async ({ id, guard, pid, pids, kind, label, detail, startedAt }) => {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
      const checkout = kind === "emulator" || !cwd ? null : await checkoutOf(cwd);
      // Tools outside any project are not the owner's dev work.
      if (kind !== "emulator" && !checkout) return null;
      return { id, guard, kind, label, detail: detail ?? "", ...checkout, startedAt, ports: kind === "emulator" ? [] : await portsOf(pids, listening) };
    }),
  );
  return full.filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

let pending = null;

/** { supported, runners }. Several open pages share one look at the system. */
export async function listRunners(options) {
  if (process.platform !== "linux") return { supported: false, runners: [] };
  pending ??= scan(options).finally(() => (pending = null));
  return { supported: true, runners: await pending };
}

async function stillRuns({ pid, ticks }) {
  const line = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  const f = line.slice(line.lastIndexOf(")") + 2).split(" ");
  return f[19] === ticks && f[0] !== "Z";
}

/**
 * Asks the given runners to end, with everything they started. Never forces:
 * a program that ignores it may be saving something. Returns, per id:
 * stopped, gone (ended before), still_running, portal or agents.
 */
export async function stopRunners(ids, options) {
  const procs = await readProcesses();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const found = new Map(identify(procs, options).map((r) => [r.id, r]));
  const outcome = {};
  const asked = [];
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
        if (err.code !== "ESRCH") console.error(`stop ${pid}: ${err.message}`);
      }
    }
    asked.push([id, runner.pids.map((pid) => byPid.get(pid))]);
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
