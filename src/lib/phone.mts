// The agent phone itself: one Android emulator on this computer, started for
// one run at a time and thrown away after it (see docs/phone.md).
//
// Two things make it safe to hand from run to run:
//   - Clean state. Every start loads the same baseline snapshot and never
//     saves. What a run did to the phone lives in that emulator process and
//     ends with it. Nothing is cleaned by hand, so nothing can be forgotten.
//   - No network. The emulator and its adb server run in a network namespace
//     that holds a loopback and nothing else. The app reaches the run's
//     backend through one adb reverse to a unix socket, and nothing else of
//     this computer, the LAN or the internet.

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { hostEnv } from "./host-env.mts";
import { processStart, readQueueSync } from "./phone-queue.mts";

const exec = promisify(execFile);

export const BASELINE_SNAPSHOT = "crewlead_clean";
export const BASELINE_FILE = "crewlead-baseline.json";
// Not persisted by Android, so it is only there when memory came from the snapshot.
export const MARKER_PROP = "debug.crewlead.baseline";
/** The config flag that accepts an emulator on this computer's own network. */
export const UNSAFE_FLAG = "unsafeShareHostNetwork";

export type Isolation = "netns" | "host";

export interface PhoneSettings {
  sdk: string;
  avd: string;
  avdHome: string;
  port: number;
  apiPort: number;
  package: string;
  gpu: string;
  isolation: Isolation;
  waitMs: number;
  bootMs: number;
  /** The longest the phone stays on for the owner after a run. 0: it does not stay on. */
  holdMs: number;
  /** With a run in line, the owner's phone gives way after this long unused. */
  idleMs: number;
}

const AVD = /^[A-Za-z0-9][\w.-]{0,60}$/;
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const GPU = new Set(["host", "auto", "swiftshader_indirect", "swangle_indirect", "off"]);

/** The raw "phone" of config.json, checked. Throws with the first problem. */
export function resolvePhoneSettings(raw: Record<string, unknown> | null | undefined, expand: (p: string) => string, env: NodeJS.ProcessEnv = process.env): PhoneSettings {
  const p = raw ?? {};
  const bad = (key: string, why: string): never => {
    throw new Error(`config "phone.${key}" ${why}`);
  };
  const int = (key: string, fallback: number, min: number, max: number) => {
    const n = p[key] === undefined ? fallback : p[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) bad(key, `must be a whole number from ${min} to ${max}`);
    return n as number;
  };
  const text = (key: string, fallback: string) => {
    const v = p[key] === undefined ? fallback : p[key];
    if (typeof v !== "string" || /[\0\n\r]/.test(v)) bad(key, "must be text");
    if (!v && key !== "package") bad(key, "must not be empty");
    return v as string;
  };
  const avd = text("avd", "crewlead_phone");
  if (!AVD.test(avd)) bad("avd", "must be the name of an Android virtual device (letters, digits, dot, dash, underscore)");
  const pkg = text("package", "");
  if (!PACKAGE.test(pkg) || pkg.length > 200) bad("package", "must be the app's Android package name, like com.example.app");
  // The console takes the even port and adb the next one, and adb only looks
  // for emulators in this range.
  const port = int("port", 5560, 5554, 5584);
  if (port % 2) bad("port", "must be an even number");
  const gpu = text("gpu", "host");
  if (!GPU.has(gpu)) bad("gpu", `must be one of ${[...GPU].join(", ")}`);
  const unsafe = p[UNSAFE_FLAG];
  if (unsafe !== undefined && typeof unsafe !== "boolean") bad(UNSAFE_FLAG, "must be true or false");
  const avdHome = p.avdHome === undefined ? (env.ANDROID_AVD_HOME ?? path.join(homedir(), ".android", "avd")) : text("avdHome", "");
  return {
    sdk: path.resolve(expand(text("sdk", "~/Android/Sdk"))),
    avd,
    avdHome: path.resolve(expand(avdHome)),
    port,
    apiPort: int("apiPort", 4000, 1, 65535),
    package: pkg,
    gpu,
    isolation: unsafe === true ? "host" : "netns",
    waitMs: int("waitMinutes", 30, 0, 600) * 60_000,
    bootMs: int("bootSeconds", 180, 20, 900) * 1000,
    holdMs: int("holdHours", 12, 0, 168) * 3_600_000,
    idleMs: int("idleMinutes", 10, 1, 600) * 60_000,
  };
}

export const adbPath = (s: PhoneSettings) => path.join(s.sdk, "platform-tools", "adb");
export const emulatorPath = (s: PhoneSettings) => path.join(s.sdk, "emulator", "emulator");
export const androidEnv = (s: PhoneSettings) => ({ ANDROID_HOME: s.sdk, ANDROID_SDK_ROOT: s.sdk, ANDROID_AVD_HOME: s.avdHome });
/** How adb names the phone. In the namespace its server finds it by address. */
export const serialOf = (s: PhoneSettings) => (s.isolation === "netns" ? `127.0.0.1:${s.port + 1}` : `emulator-${s.port}`);

/** The folder of the virtual device, as its .ini names it. */
export function avdDir(s: PhoneSettings): string {
  try {
    const named = /^path=(.+)$/m.exec(readFileSync(path.join(s.avdHome, `${s.avd}.ini`), "utf8"))?.[1]?.trim();
    if (named && path.isAbsolute(named)) return named;
  } catch {
    // No .ini: the default place.
  }
  return path.join(s.avdHome, `${s.avd}.avd`);
}

/**
 * The emulator's arguments. A run loads the baseline and must never fall back
 * to a normal boot, which would show whatever the disk holds. `prepare` is the
 * one boot that wipes the device and may save.
 */
export function emulatorArgs(s: PhoneSettings, mode: "run" | "prepare"): string[] {
  return [
    "-avd", s.avd,
    "-port", String(s.port),
    "-no-window", "-no-audio", "-no-boot-anim", "-no-metrics",
    "-gpu", s.gpu,
    // Nothing of this computer goes into the phone: no camera, and no
    // clipboard, which may hold a password the owner just copied.
    "-camera-back", "none", "-camera-front", "none",
    "-feature", "-ClipboardSharing",
    ...(mode === "run"
      ? ["-snapshot", BASELINE_SNAPSHOT, "-force-snapshot-load", "-no-snapshot-save"]
      : ["-wipe-data", "-no-snapshot-load"]),
  ];
}

const BWRAP = ["--dev-bind", "/", "/", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--die-with-parent"];

// The two live and die together. When the emulator ends, the shell ends and
// the namespace with it, so the run sees at once that its phone is gone. When
// the adb server ends, it takes the emulator along: a server that died would
// otherwise be started again by the next adb call, outside the namespace.
const NETNS_SCRIPT =
  'D=$1; A=$2; shift 2; "$@" >"$D/emulator.log" 2>&1 & E=$!; ("$A" nodaemon server >"$D/adb-server.log" 2>&1; kill "$E" 2>/dev/null) & wait "$E"';

/**
 * The command that starts the emulator and its own adb server inside a new
 * network namespace. bubblewrap makes the namespace without root, brings up
 * its loopback, and ends everything in it when the run process dies.
 */
export function netnsCommand(s: PhoneSettings, dir: string, argv: string[]): { cmd: string; args: string[] } {
  return {
    cmd: "bwrap",
    args: [...BWRAP, "--setenv", "ADB_SERVER_SOCKET", adbSocketSpec(dir), "--", "/bin/sh", "-c", NETNS_SCRIPT, "sh", dir, adbPath(s), emulatorPath(s), ...argv],
  };
}

/** Runs a program inside a fresh namespace of the same kind, for `phone:prepare`. */
export const netnsWrap = (cmd: string, args: string[]) => ({ cmd: "bwrap", args: [...BWRAP, "--", cmd, ...args] });

const adbSocket = (dir: string) => path.join(dir, "adb.sock");
const adbSocketSpec = (dir: string) => `localfilesystem:${adbSocket(dir)}`;
export const backendSocket = (dir: string) => path.join(dir, "backend.sock");

/** Whether this computer can make a network namespace without root. Null: yes. */
export async function isolationProblem(): Promise<string | null> {
  try {
    await exec("bwrap", [...BWRAP, "--", "/bin/true"], { timeout: 15_000, env: hostEnv("emulator") });
    return null;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === "ENOENT") return "bubblewrap (the program bwrap) is not installed";
    return `bubblewrap could not make a network namespace: ${String(e.stderr || e.message).trim().split("\n")[0]}`;
  }
}

export interface Baseline {
  marker: string;
  snapshot: string;
  avd: string;
  gpu: string;
  isolation: Isolation;
  createdAt: string;
  /** The apps a user can install that the clean phone already has. */
  packages: string[];
}

export function parseBaseline(text: string): Baseline | null {
  try {
    const b = JSON.parse(text) as Partial<Baseline>;
    const ok =
      typeof b.marker === "string" && /^[a-f0-9]{16,64}$/.test(b.marker) && b.snapshot === BASELINE_SNAPSHOT && typeof b.avd === "string" &&
      typeof b.gpu === "string" && (b.isolation === "netns" || b.isolation === "host") && typeof b.createdAt === "string" &&
      Array.isArray(b.packages) && b.packages.every((p) => typeof p === "string");
    return ok ? (b as Baseline) : null;
  } catch {
    return null;
  }
}

export const newMarker = () => randomBytes(16).toString("hex");

/**
 * Why the phone can not be handed out, as lines for the owner. Empty: ready.
 * `isolation` is the result of isolationProblem(), passed in so tests need no
 * bubblewrap.
 */
export function setupProblems(s: PhoneSettings, o: { baselineText: string | null; isolation: string | null; has: (file: string) => boolean }): string[] {
  const problems: string[] = [];
  for (const [what, file] of [["adb", adbPath(s)], ["the emulator", emulatorPath(s)]] as const) {
    if (!o.has(file)) problems.push(`${what} is not at ${file}. Set "phone.sdk" to your Android SDK.`);
  }
  if (s.isolation === "netns" && o.isolation) {
    problems.push(`${o.isolation}. Without it the phone would share this computer's network, so it stays off. See docs/phone.md ("If the namespace can not be made").`);
  }
  const baseline = o.baselineText === null ? null : parseBaseline(o.baselineText);
  if (!baseline) problems.push(`The phone "${s.avd}" has no clean baseline. Run "npm run phone:prepare" once.`);
  else if (baseline.avd !== s.avd || baseline.gpu !== s.gpu || baseline.isolation !== s.isolation) {
    // A snapshot only loads under the settings it was saved with.
    problems.push(`The clean baseline of the phone was made for other settings (avd, gpu or network mode). Run "npm run phone:prepare" again.`);
  }
  return problems;
}

export async function readSetupProblems(s: PhoneSettings): Promise<string[]> {
  const baselineText = await readFile(path.join(avdDir(s), BASELINE_FILE), "utf8").catch(() => null);
  return setupProblems(s, { baselineText, isolation: s.isolation === "netns" ? await isolationProblem() : null, has: existsSync });
}

// ---- Processes.

/** Every process below `root`, from /proc. */
export function descendants(root: number): { pid: number; name: string }[] {
  const children = new Map<number, { pid: number; name: string }[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const line = readFileSync(`/proc/${entry}/stat`, "utf8");
      const name = line.slice(line.indexOf("(") + 1, line.lastIndexOf(")"));
      const ppid = Number(line.slice(line.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), { pid: Number(entry), name }]);
    } catch {
      // Ended while we looked.
    }
  }
  const out: { pid: number; name: string }[] = [];
  const walk = (pid: number) => {
    for (const child of children.get(pid) ?? []) {
      out.push(child);
      walk(child.pid);
    }
  };
  walk(root);
  return out;
}

interface Recorded {
  pid: number;
  ticks: string;
  runId: string;
}

const recordFile = (dir: string) => path.join(dir, "emulator.json");

function readRecord(dir: string): Recorded | null {
  try {
    const r = JSON.parse(readFileSync(recordFile(dir), "utf8")) as Partial<Recorded>;
    return Number.isInteger(r.pid) && typeof r.ticks === "string" && typeof r.runId === "string" ? (r as Recorded) : null;
  } catch {
    return null;
  }
}

/**
 * Ends the emulator a dead run left behind, if there is one. The record
 * names the process by pid and start time, so a pid that was handed out
 * again is never killed. Returns the run it belonged to.
 */
export function killRecordedEmulator(dir: string): string | null {
  const r = readRecord(dir);
  if (!r) return null;
  let killed: string | null = null;
  if (processStart(r.pid) === r.ticks) {
    for (const pid of [r.pid, ...descendants(r.pid).map((p) => p.pid)]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    killed = r.runId;
  }
  for (const file of [recordFile(dir), adbSocket(dir), backendSocket(dir)]) rmSync(file, { force: true });
  return killed;
}

/**
 * For the cleanup sweep: ends an emulator whose run is gone while no run has
 * the phone. In the namespace mode the emulator dies with its run by itself.
 * This is for the unsafe mode, and for a namespace that outlived a crash.
 * Sockets are left alone: a run that takes the phone this very moment makes
 * its own, and removes old ones itself.
 */
export function sweepPhone(dir: string): string | null {
  const r = readRecord(dir);
  if (!r || readQueueSync(path.join(dir, "queue")).holder) return null;
  if (processStart(r.pid) !== r.ticks) return null;
  for (const pid of [r.pid, ...descendants(r.pid).map((p) => p.pid)]) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  return r.runId;
}

/** The pids of emulators of this user that have the virtual device open. */
export function emulatorsOf(avd: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
      const at = argv.indexOf("-avd");
      if (/(^|\/)(qemu-system[^/]*|emulator[^/]*)$/.test(argv[0] ?? "") && (argv[at + 1] === avd && at > 0 || argv.includes(`@${avd}`))) found.push(Number(entry));
    } catch {
      // Ended while we looked, or not ours to read.
    }
  }
  return found;
}

/**
 * Removes the lock files an emulator leaves in its device folder when it is
 * killed. The emulator writes its pid into them, and inside a pid namespace
 * that is a small number every later emulator finds "alive", so a killed run
 * would lock the phone for good. Only called by the run that has the phone,
 * after it made sure that no emulator has the device open.
 */
export function clearStaleLocks(dir: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) if (name.endsWith(".lock")) rmSync(path.join(dir, name), { recursive: true, force: true });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function socketAnswers(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(file);
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(2_000, () => done(false));
  });
}

export class PhoneError extends Error {}

export interface PhoneSessionOptions {
  settings: PhoneSettings;
  /** <dataDir>/phone: sockets, logs and the record of the running emulator. */
  dir: string;
  runId: string;
  log: (line: string) => void;
}

/** One run's time with the phone: from a fresh start off the baseline to the end of the emulator. */
export class PhoneSession {
  readonly serial: string;
  private readonly o: PhoneSessionOptions;
  private readonly adbBin: string;
  private readonly adbEnv: Record<string, string>;
  private child: ChildProcess | null = null;
  private up = false;

  constructor(o: PhoneSessionOptions) {
    this.o = o;
    this.serial = serialOf(o.settings);
    this.adbBin = adbPath(o.settings);
    this.adbEnv = hostEnv("adb", androidEnv(o.settings));
    // A unix socket's path has a hard limit of 107 bytes.
    if (Buffer.byteLength(adbSocket(o.dir)) > 100) throw new PhoneError(`The data folder's path is too long for the phone's sockets: ${o.dir}`);
  }

  get running(): boolean {
    return this.up && this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  private get netns(): boolean {
    return this.o.settings.isolation === "netns";
  }

  private adbArgs(args: string[], device = true): string[] {
    return [...(this.netns ? ["-L", adbSocketSpec(this.o.dir)] : []), ...(device ? ["-s", this.serial] : []), ...args];
  }

  /**
   * In the namespace an adb call must never start a server: it would start
   * outside, on this computer's network. So the server is asked first whether
   * it is there.
   */
  private async serverUp(): Promise<void> {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) throw new PhoneError("The phone is not running");
    if (this.netns && !(await socketAnswers(adbSocket(this.o.dir)))) throw new PhoneError("The phone's adb server does not answer");
  }

  async adb(args: string[], opts: { timeout?: number; encoding?: "buffer"; device?: boolean } = {}): Promise<{ stdout: string & Buffer }> {
    await this.serverUp();
    return exec(this.adbBin, this.adbArgs(args, opts.device ?? true), {
      timeout: opts.timeout ?? 30_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: opts.encoding ?? "utf8",
      env: this.adbEnv,
    } as never) as unknown as Promise<{ stdout: string & Buffer }>;
  }

  /** A long running adb command (the screen recording). */
  spawnAdb(args: string[]): ChildProcess {
    if (!this.running) throw new PhoneError("The phone is not running");
    return spawn(this.adbBin, this.adbArgs(args), { stdio: "ignore", env: this.adbEnv });
  }

  adbSync(args: string[]): void {
    if (!this.running || (this.netns && !existsSync(adbSocket(this.o.dir)))) return;
    execFileSync(this.adbBin, this.adbArgs(args), { env: this.adbEnv, timeout: 5_000, stdio: "ignore" });
  }

  /** Where the phone's localhost:<apiPort> ends up: a unix socket in the namespace mode. */
  get backendSocket(): string | null {
    return this.netns ? backendSocket(this.o.dir) : null;
  }

  /**
   * Starts the emulator from the baseline and checks that it really is the
   * baseline. Only the holder of the phone may call this.
   */
  async start(shouldStop: () => boolean = () => false): Promise<void> {
    const { settings: s, dir, log } = this.o;
    const problems = await readSetupProblems(s);
    if (problems.length) throw new PhoneError(problems.join(" "));
    const baseline = parseBaseline(await readFile(path.join(avdDir(s), BASELINE_FILE), "utf8"))!;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const left = killRecordedEmulator(dir);
    if (left) log(`phone: ended the emulator that ${left} left running`);
    if (!this.netns) {
      // Somebody's own emulator on our port is not ours to stop or to use.
      // adb keeps the name of an emulator that just ended for a moment, so
      // one look is not enough to say so.
      const taken = async () => {
        const devices = await exec(this.adbBin, ["devices"], { env: this.adbEnv, timeout: 20_000 }).then((r) => r.stdout, () => "");
        return new RegExp(`^${this.serial}\\s+device`, "m").test(devices);
      };
      for (let i = 0; (await taken()); i++) {
        if (i >= 10) throw new PhoneError(`Another emulator already uses port ${s.port}. Close it, or set "phone.port" to a free even port.`);
        await sleep(1_000);
      }
    }
    // The device is crewlead's own, but a person can still open it by hand.
    if (emulatorsOf(s.avd).length) throw new PhoneError(`The virtual device "${s.avd}" is open in another emulator. Close it. It is the agents' phone and should not be used by hand.`);
    clearStaleLocks(avdDir(s));

    const args = emulatorArgs(s, "run");
    const out = openSync(path.join(dir, this.netns ? "sandbox.log" : "emulator.log"), "w", 0o600);
    try {
      const { cmd, args: argv } = this.netns ? netnsCommand(s, dir, args) : { cmd: emulatorPath(s), args };
      this.child = spawn(cmd, argv, { stdio: ["ignore", out, out], env: hostEnv("emulator", androidEnv(s)) });
    } finally {
      closeSync(out);
    }
    const child = this.child;
    const failed = new Promise<never>((_, reject) => child.once("error", (err) => reject(new PhoneError(`The emulator could not start: ${err.message}`))));
    failed.catch(() => {});
    if (!child.pid) await failed;
    const tmp = `${recordFile(dir)}.tmp`;
    await writeFile(tmp, JSON.stringify({ pid: child.pid as number, ticks: processStart(child.pid as number) ?? "unknown", runId: this.o.runId } satisfies Recorded), { mode: 0o600 });
    await rename(tmp, recordFile(dir));
    this.up = true;

    const deadline = Date.now() + s.bootMs;
    const started = Date.now();
    for (;;) {
      if (shouldStop()) throw new PhoneError("The run ended while the phone was starting");
      if (child.exitCode !== null || child.signalCode !== null) {
        const tail = await readFile(path.join(dir, "emulator.log"), "utf8").then((t) => t.trim().split("\n").slice(-3).join(" | "), () => "");
        throw new PhoneError(`The emulator ended while starting. If its snapshot no longer loads, run "npm run phone:prepare" again. ${tail}`.trim());
      }
      if (Date.now() > deadline) throw new PhoneError(`The phone did not start in ${Math.round(s.bootMs / 1000)} seconds`);
      if (this.netns) {
        if (!(await socketAnswers(adbSocket(dir)))) {
          await sleep(300);
          continue;
        }
        // The server looks for emulators once, when it starts, which was before this one listened.
        await this.adb(["connect", this.serial], { device: false, timeout: 10_000 }).catch(() => {});
      }
      const booted = await this.adb(["shell", "getprop", "sys.boot_completed"], { timeout: 5_000 }).then((r) => String(r.stdout).trim(), () => "");
      if (booted === "1") break;
      await sleep(500);
    }

    const marker = String((await this.adb(["shell", "getprop", MARKER_PROP])).stdout).trim();
    if (marker !== baseline.marker) throw new PhoneError('The phone did not start from its clean baseline. Run "npm run phone:prepare" again.');
    const packages = await this.userPackages();
    const extra = [...packages].filter((p) => !baseline.packages.includes(p));
    if (extra.length) throw new PhoneError(`The phone's baseline is not clean: it holds ${extra.join(", ")}. Run "npm run phone:prepare" again.`);
    const forwards = String((await this.adb(["reverse", "--list"])).stdout).trim();
    if (forwards) throw new PhoneError("The phone started with a port forward already set");
    log(`phone: started from the clean baseline in ${((Date.now() - started) / 1000).toFixed(1)} s (${s.isolation === "netns" ? "own network namespace" : "UNSAFE: on this computer's network"})`);
  }

  async userPackages(): Promise<Set<string>> {
    const out = String((await this.adb(["shell", "pm", "list", "packages", "-3"])).stdout);
    return new Set(out.split("\n").map((l) => l.trim().replace(/^package:/, "")).filter((l) => /^[\w.]+$/.test(l)));
  }

  private emulatorPids(): number[] {
    const pid = this.child?.pid;
    if (!pid) return [];
    return this.netns ? descendants(pid).filter((p) => p.name.startsWith("qemu-system")).map((p) => p.pid) : [pid];
  }

  /** Ends the emulator. Everything the run did on the phone ends with it. */
  async stop(): Promise<void> {
    const child = this.child;
    this.up = false;
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>((r) => child.once("exit", () => r()));
      // Asked nicely first, so the emulator removes its own temp files.
      const emulators = this.emulatorPids();
      for (const pid of emulators) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Gone already.
        }
      }
      const until = Date.now() + 8_000;
      while (Date.now() < until && emulators.some((pid) => processStart(pid) !== null)) await sleep(200);
      child.kill("SIGKILL");
      await Promise.race([gone, sleep(5_000)]);
    }
    this.child = null;
    await Promise.all([recordFile(this.o.dir), adbSocket(this.o.dir), backendSocket(this.o.dir)].map((f) => rm(f, { force: true })));
  }

  /** The same for a signal handler. The namespace dies with its first process. */
  stopSync(): void {
    const child = this.child;
    this.up = false;
    this.child = null;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      for (const pid of [...descendants(child.pid).map((p) => p.pid), child.pid]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone already.
        }
      }
    }
    for (const file of [recordFile(this.o.dir), adbSocket(this.o.dir), backendSocket(this.o.dir)]) rmSync(file, { force: true });
  }
}

/** Whether a baseline file is there, for a quick look by the dashboard. */
export async function hasBaseline(s: PhoneSettings): Promise<boolean> {
  return (await stat(path.join(avdDir(s), BASELINE_FILE)).catch(() => null)) !== null;
}
