// Builds the agent's branch into an APK inside a throwaway container. Gradle,
// pub packages and Dart build hooks all run code at build time, and that code
// is whatever the agent committed, so none of it may run on the host.
//
// What the host itself does with the agent's repo is kept to two things:
// resolve one ref, and read objects. The source leaves as `git archive` of one
// commit, made from a scratch repo the host owns, so no config, hook or filter
// from the agent's repo can run. Nothing of the host is mounted: the source
// goes in on stdin and the APK comes out as a tar stream the host reads itself.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { hostEnv } from "./host-env.mts";
import { INSTANCE_LABEL, RUN_LABEL, roleLabel, runName } from "./labels.mts";
import { isRefName, isSha, safeGitArgs, safeGitEnv } from "./safe-git.mjs";

export { RUN_LABEL };
export const ROLE_LABEL = roleLabel("app-build");
const WORK = "/work";
const CACHE = "/cache";
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const BUILD_FILE_MAX = 10 * 1024 * 1024;
const QUICK = 60_000;

export interface BuildFile {
  // On this PC. Config only, never a path taken from the agent's tree.
  host: string;
  // Where the build sees it, from the repo root.
  path: string;
}

export interface BuildSettings {
  image: string;
  commands: string[][];
  appDir: string;
  apkPath: string;
  files: BuildFile[];
  cache: "issue" | "shared" | "none";
  memory: string;
  cpus: number;
  pids: number;
  deadlineMs: number;
  maxApkBytes: number;
  network: string;
}

export type BuildFailure = "build_failed" | "build_timeout" | "build_unavailable" | "build_stopped";
export type BuildResult = { ok: true; sha: string; apk: string } | { ok: false; error: BuildFailure; message: string };

export class BuildError extends Error {
  code: BuildFailure;
  constructor(code: BuildFailure, message: string) {
    super(message);
    this.code = code;
  }
}

// ---- Validation. Everything below ends up as an argument to git or docker.

const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,40}$/;
const NAME = /^[A-Za-z0-9][\w.-]{0,120}$/;
const IMAGE = /^[A-Za-z0-9][\w./:@-]{0,250}$/;
const SEGMENT = /^[\w@+.-]+$/;

/** A path inside the source tree: relative, no "..", nothing docker or tar could read as an option. */
export function isSafeRelPath(v: unknown): v is string {
  if (typeof v !== "string" || !v || v.length > 300 || v.startsWith("-")) return false;
  return v.split("/").every((part) => SEGMENT.test(part) && part !== "." && part !== "..");
}

export function refFor(branch: string): string {
  if (!isRefName(branch)) {
    throw new BuildError("build_unavailable", "The branch name is not one this PC will build.");
  }
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}

/** The image must name a user that is not root: the build runs as that user. */
export function isNonRootUser(user: unknown): boolean {
  if (typeof user !== "string") return false;
  const who = user.split(":")[0].trim();
  return who !== "" && who !== "root" && !/^0+$/.test(who);
}

export function resolveBuildSettings(
  raw: Record<string, unknown> | null | undefined,
  o: { apiPort: number; expand: (p: string) => string },
): BuildSettings {
  const p = raw ?? {};
  const bad = (key: string, why: string): never => {
    throw new Error(`config "phone.${key}" ${why}`);
  };
  const int = (key: string, fallback: number, min: number, max: number) => {
    const n = p[key] === undefined ? fallback : Number(p[key]);
    if (!Number.isInteger(n) || n < min || n > max) bad(key, `must be a whole number from ${min} to ${max}`);
    return n;
  };

  const image = String(p.buildImage ?? "crewlead-app-build:local");
  if (!IMAGE.test(image)) bad("buildImage", "is not a valid image name");

  const appDir = String(p.appDir ?? ".");
  if (appDir !== "." && !isSafeRelPath(appDir)) bad("appDir", "must be a folder inside the repo, like app or apps/mobile");
  const apkPath = String(p.apkPath ?? "build/app/outputs/flutter-apk/app-debug.apk");
  if (!isSafeRelPath(apkPath)) bad("apkPath", "must be a path inside the app folder");

  const commands = (p.buildCommands ?? [
    ["flutter", "pub", "get"],
    ["flutter", "build", "apk", "--debug", `--dart-define=API_BASE_URL=http://localhost:${o.apiPort}`],
  ]) as unknown;
  const okCommand = (c: unknown) =>
    Array.isArray(c) && c.length > 0 && c.every((a) => typeof a === "string" && a.length > 0 && !a.includes("\0")) && /^[\w./][\w./-]*$/.test(c[0]);
  if (!Array.isArray(commands) || !commands.length || !commands.every(okCommand)) {
    bad("buildCommands", 'must be a list of commands, each a list of words, like [["flutter", "pub", "get"]]');
  }

  const files = (p.buildFiles ?? []) as unknown;
  if (!Array.isArray(files)) bad("buildFiles", "must be a list of { host, path }");
  const buildFiles = (files as unknown[]).map((f) => {
    const { host, path: to } = (f ?? {}) as Record<string, unknown>;
    if (typeof host !== "string" || !/^(\/|~\/)/.test(host)) bad("buildFiles", 'needs "host" as a full path on this PC');
    if (!isSafeRelPath(to)) bad("buildFiles", 'needs "path" as a path inside the repo, like .env.dev');
    return { host: path.resolve(o.expand(host as string)), path: to as string };
  });

  const cache = String(p.buildCache ?? "issue");
  if (cache !== "issue" && cache !== "shared" && cache !== "none") bad("buildCache", 'must be "issue", "shared" or "none"');
  const memory = String(p.buildMemory ?? "8g").toLowerCase();
  if (!/^[1-9]\d{0,5}[mg]$/.test(memory)) bad("buildMemory", 'must look like "8g" or "6000m"');
  const network = String(p.buildNetwork ?? "bridge");
  if (!NAME.test(network) || network === "host") bad("buildNetwork", "must be the name of a Docker network, and not host");

  return {
    image,
    commands: commands as string[][],
    appDir,
    apkPath,
    files: buildFiles,
    cache: cache as BuildSettings["cache"],
    memory,
    cpus: int("buildCpus", 4, 1, 64),
    pids: int("buildPids", 4096, 256, 65536),
    deadlineMs: int("buildMinutes", 15, 1, 120) * 60_000,
    maxApkBytes: int("maxApkMb", 500, 1, 4096) * 1024 * 1024,
    network,
  };
}

// ---- Commands. Pure, so tests can read exactly what would run.

export interface Command {
  cmd: string;
  args: string[];
  env: Record<string, string>;
}

// The agent can write the config of its own repo. The shared flags switch
// off every way git has to start a program from config; attributes are added
// here because `git archive` reads them.
export const GIT_HARDENED = ["--no-pager", ...safeGitArgs({ untrusted: true }), "-c", "core.attributesFile=/dev/null"];

// Built from the small environment, not from this process's own.
const gitEnv = (extra: Record<string, string>) =>
  ({
    ...safeGitEnv({ untrusted: true, env: hostEnv("git") }),
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...extra,
  }) as Record<string, string>;

// The ceiling keeps git from walking up into some other repo when the path
// holds none.
const inRepo = (repo: string, args: string[]): Command => ({
  cmd: "git",
  args: [...GIT_HARDENED, "-C", repo, ...args],
  env: gitEnv({ GIT_CEILING_DIRECTORIES: path.dirname(repo) }),
});

export const resolveShaCommand = (repo: string, ref: string) =>
  inRepo(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);

export const objectsDirCommand = (repo: string) => inRepo(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);

// `git archive` runs smudge filters, and a filter is a program named in the
// repo's config. So it runs in a scratch repo with the host's own empty
// config, and only borrows the agent repo's objects, which are plain data.
// Attributes in the tree can still name a filter, but none is defined here.
export function archiveCommand(scratchGitDir: string, objectsDir: string, sha: string): Command {
  if (!isSha(sha)) throw new BuildError("build_unavailable", "The branch did not resolve to a commit id.");
  return {
    cmd: "git",
    args: [...GIT_HARDENED, `--git-dir=${scratchGitDir}`, "archive", "--format=tar", sha],
    env: gitEnv({ GIT_ALTERNATE_OBJECT_DIRECTORIES: objectsDir }),
  };
}

const docker = (args: string[]): Command => ({ cmd: "docker", args, env: hostEnv("docker") });

export const containerName = (issueId: string, suffix: string) => `${runName("crewlead-build-", issueId)}-${suffix}`;

export const cacheVolume = (issueId: string, cache: BuildSettings["cache"]) =>
  cache === "none" ? null : cache === "shared" ? runName("crewlead-build-cache-", "shared") : runName("crewlead-build-cache-", issueId);

export function containerArgs(o: { name: string; issueId: string; settings: BuildSettings; network?: string; env?: Record<string, string> }): string[] {
  const s = o.settings;
  const network = o.network ?? s.network;
  const env = Object.entries(o.env ?? {});
  if (!ID.test(o.issueId) || !NAME.test(o.name) || !NAME.test(network) || network === "host") {
    throw new BuildError("build_unavailable", "This PC's build setup has a name Docker would not take.");
  }
  if (!env.every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/[\0\n\r]/.test(value))) {
    throw new BuildError("build_unavailable", "This PC's build setup has a variable Docker would not take.");
  }
  const volume = cacheVolume(o.issueId, s.cache);
  return [
    "run", "--detach", "--rm", "--init",
    "--name", o.name,
    "--label", `${RUN_LABEL}=${o.issueId}`,
    "--label", ROLE_LABEL,
    "--label", INSTANCE_LABEL,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--memory", s.memory,
    // Same as memory: no swap on top of the cap.
    "--memory-swap", s.memory,
    "--cpus", String(s.cpus),
    "--pids-limit", String(s.pids),
    "--network", network,
    // No source, so Docker makes an anonymous volume that goes with the container.
    "--mount", `type=volume,dst=${WORK}`,
    ...(volume ? ["--mount", `type=volume,src=${volume},dst=${CACHE}`] : []),
    "--env", `PUB_CACHE=${CACHE}/pub`,
    "--env", `GRADLE_USER_HOME=${CACHE}/gradle`,
    // Where the run's build gateway is. Never a secret: this shows in `docker inspect`.
    ...env.flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    "--workdir", WORK,
    "--entrypoint", "sleep",
    s.image,
    // The container ends by itself a little after the deadline, even when
    // this process died and nobody is left to remove it.
    String(Math.ceil(s.deadlineMs / 1000) + 120),
  ];
}

export const unpackCommand = (name: string) => docker(["exec", "--interactive", name, "tar", "-x", "-f", "-", "-C", WORK]);

// The path is an argument to the script, never part of its text.
export const putFileCommand = (name: string, to: string) =>
  docker([
    "exec", "--interactive", "--workdir", WORK, name,
    "sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && rm -rf -- "$1" && cat > "$1" && chmod 444 -- "$1"', "put", to,
  ]);

const appRoot = (s: BuildSettings) => (s.appDir === "." ? WORK : `${WORK}/${s.appDir}`);

export const stepCommand = (name: string, s: BuildSettings, argv: string[]) => docker(["exec", "--workdir", appRoot(s), name, ...argv]);

// "-" as the target makes docker write a tar stream instead of files.
export const copyOutCommand = (name: string, s: BuildSettings) => docker(["cp", `${name}:${appRoot(s)}/${s.apkPath}`, "-"]);

// ---- Running things. Injectable, so tests need neither docker nor git.

export interface StepOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  input?: Buffer;
}

export interface BuildTools {
  run(c: Command, o: StepOptions): Promise<{ stdout: string; stderr: string }>;
  /** Feeds the first command's output to the second. */
  pipe(from: Command, to: Command, o: StepOptions): Promise<void>;
  /** Hands the command's output to `sink` as it comes. */
  read<T>(c: Command, o: StepOptions, sink: (chunks: AsyncIterable<Buffer>) => Promise<T>): Promise<T>;
}

export class ToolError extends Error {
  output: string;
  reason: "timeout" | "abort" | "exit" | "spawn";
  constructor(message: string, reason: ToolError["reason"], output = "") {
    super(message);
    this.reason = reason;
    this.output = output;
  }
}

const KEEP = 64 * 1024;
const keepTail = (text: string, chunk: Buffer) => (text + chunk.toString("utf8")).slice(-KEEP);

function settle(child: ChildProcess, c: Command, o: StepOptions, collectStdout: boolean) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let why: "timeout" | "abort" | null = null;
    if (collectStdout) child.stdout?.on("data", (d: Buffer) => (stdout = keepTail(stdout, d)));
    child.stderr?.on("data", (d: Buffer) => (stderr = keepTail(stderr, d)));
    // A reader that went away must not take this process down with EPIPE.
    child.stdin?.on("error", () => {});
    const kill = (reason: "timeout" | "abort") => {
      why ??= reason;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => kill("timeout"), o.timeoutMs);
    const onAbort = () => kill("abort");
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (err?: ToolError) => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };
    // No arguments in the label: they hold host paths, and the agent may read this.
    const what = c.cmd === "docker" ? `docker ${c.args[0]}` : c.cmd;
    child.once("error", (err) => done(new ToolError(`${what} could not start: ${err.message}`, "spawn")));
    child.once("close", (code) => {
      if (code === 0 && !why) return done();
      const output = [stdout, stderr].filter(Boolean).join("\n");
      if (why === "timeout") return done(new ToolError(`${what} ran out of time`, "timeout", output));
      if (why === "abort") return done(new ToolError(`${what} was stopped`, "abort", output));
      done(new ToolError(`${what} ended with code ${code}`, "exit", output));
    });
  });
}

export const hostTools: BuildTools = {
  run(c, o) {
    const child = spawn(c.cmd, c.args, { env: c.env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin?.end(o.input);
    return settle(child, c, o, true);
  },
  async pipe(from, to, o) {
    const a = spawn(from.cmd, from.args, { env: from.env, stdio: ["ignore", "pipe", "pipe"] });
    const b = spawn(to.cmd, to.args, { env: to.env, stdio: ["pipe", "pipe", "pipe"] });
    a.stdout?.on("error", () => {});
    a.stdout?.pipe(b.stdin!);
    // A reader that died leaves the writer blocked on a full pipe until its
    // timeout, so the writer goes with it.
    let readerFirst = false;
    b.once("close", () => {
      if (a.exitCode === null && a.signalCode === null) {
        readerFirst = true;
        a.stdout?.destroy();
        a.kill("SIGKILL");
      }
    });
    const [first, second] = await Promise.allSettled([settle(a, from, o, false), settle(b, to, o, true)]);
    // Whoever broke first has the real error.
    if (readerFirst && second.status === "rejected") throw second.reason;
    if (first.status === "rejected") throw first.reason;
    if (second.status === "rejected") throw second.reason;
  },
  async read(c, o, sink) {
    const child = spawn(c.cmd, c.args, { env: c.env, stdio: ["ignore", "pipe", "pipe"] });
    const exit = settle(child, c, o, false).then(
      () => null,
      (err: ToolError) => err,
    );
    try {
      return await sink(child.stdout!);
    } catch (err) {
      child.kill("SIGKILL");
      const failed = await exit;
      // A timeout or a stop explains the short stream, so it wins.
      if (failed && failed.reason !== "exit") throw failed;
      const detail = failed?.output.trim().split("\n").pop();
      throw new Error(detail ? `${(err as Error).message} (${detail})` : (err as Error).message);
    } finally {
      // Enough was read: whatever docker still has to say is not needed.
      child.stdout?.destroy();
      child.kill("SIGKILL");
    }
  },
};

// ---- The APK on its way out.

function tarSize(header: Buffer): number {
  // A set top bit means a binary size, used only above 8 GB.
  if (header[124] & 0x80) return Number.POSITIVE_INFINITY;
  const text = header.subarray(124, 136).toString("latin1").replace(/[\0 ]/g, "");
  return /^[0-7]+$/.test(text) ? Number.parseInt(text, 8) : Number.NaN;
}

/**
 * Reads the tar stream of `docker cp <container>:<file> -` and writes its one
 * file to `dest`. The host parses the stream itself instead of letting docker
 * write files: the container decides what is at that path, and a folder or a
 * link there must not become a tree or a link on this PC, nor fill its disk.
 */
export async function saveSingleFileFromTar(chunks: AsyncIterable<Buffer>, dest: string, maxBytes: number): Promise<number> {
  const source = chunks[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  const take = async (n: number) => {
    while (pending.length < n) {
      const next = await source.next();
      if (next.done) throw new Error("no file came out of the build container");
      pending = Buffer.concat([pending, next.value]);
    }
    const out = pending.subarray(0, n);
    pending = pending.subarray(n);
    return out;
  };

  try {
    let size = 0;
    for (let extras = 0; ; extras++) {
      const header = await take(512);
      if (header.every((b) => b === 0)) throw new Error("the build left no file at the APK path");
      const type = String.fromCharCode(header[156]);
      size = tarSize(header);
      if (Number.isNaN(size)) throw new Error("the build container sent a broken archive");
      // Extended headers (long names, file attributes) come before the entry.
      if (type === "x" || type === "g") {
        if (extras >= 4 || size > 1024 * 1024) throw new Error("the build container sent a broken archive");
        await take(Math.ceil(size / 512) * 512);
        continue;
      }
      if (type === "2" || type === "1") throw new Error("the APK path is a link, not a file");
      if (type === "5") throw new Error("the APK path is a folder, not a file");
      if (type !== "0" && type !== "\0") throw new Error("the APK path is not a regular file");
      break;
    }
    if (size < ZIP_MAGIC.length) throw new Error("the APK is empty");
    if (size > maxBytes) throw new Error(`the APK is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
    const head = await take(ZIP_MAGIC.length);
    if (!head.equals(ZIP_MAGIC)) throw new Error("the file at the APK path is not an APK");

    const file = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.write(head);
      let left = size - head.length;
      while (left > 0) {
        if (!pending.length) {
          const next = await source.next();
          if (next.done) throw new Error("the APK came out cut short");
          pending = next.value;
        }
        const part = pending.subarray(0, Math.min(left, pending.length));
        pending = pending.subarray(part.length);
        await file.write(part);
        left -= part.length;
      }
    } catch (err) {
      await rm(dest, { force: true });
      throw err;
    } finally {
      await file.close();
    }
    return size;
  } finally {
    await source.return?.();
  }
}

/** The last look before `adb install`: a plain file, not too big, a zip. */
export async function verifyApk(file: string, maxBytes: number): Promise<void> {
  const info = await lstat(file).catch(() => null);
  if (!info) throw new Error("the APK did not arrive on this PC");
  if (!info.isFile()) throw new Error("the APK is not a regular file");
  if (info.size < ZIP_MAGIC.length || info.size > maxBytes) throw new Error("the APK has an impossible size");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const head = Buffer.alloc(ZIP_MAGIC.length);
    await handle.read(head, 0, head.length, 0);
    if (!head.equals(ZIP_MAGIC)) throw new Error("the file at the APK path is not an APK");
  } finally {
    await handle.close();
  }
}

// ---- The build.

async function readBuildFiles(files: BuildFile[]) {
  const out: { path: string; data: Buffer }[] = [];
  for (const f of files) {
    const handle = await open(f.host, constants.O_RDONLY).catch(() => null);
    try {
      const info = await handle?.stat();
      if (!handle || !info?.isFile() || info.size > BUILD_FILE_MAX) {
        // The host path stays out of the message: the agent reads it.
        throw new BuildError("build_unavailable", `This PC could not add ${f.path} to the build (missing, not a file, or over 10 MB).`);
      }
      out.push({ path: f.path, data: await handle.readFile() });
    } finally {
      await handle?.close();
    }
  }
  return out;
}

// A bare repo made by hand: nothing from a template, no hooks, and a config
// that only the host ever wrote.
async function makeScratchRepo(dir: string) {
  await mkdir(path.join(dir, "objects"), { recursive: true });
  await mkdir(path.join(dir, "refs"), { recursive: true });
  await writeFile(path.join(dir, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(dir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n");
}

/** Removes build containers left by a run that died. Without an id: all of them. */
export async function removeBuildContainers(tools: BuildTools = hostTools, issueId?: string): Promise<number> {
  if (issueId !== undefined && !ID.test(issueId)) return 0;
  const filters = ["--filter", `label=${ROLE_LABEL}`, "--filter", `label=${INSTANCE_LABEL}`, ...(issueId ? ["--filter", `label=${RUN_LABEL}=${issueId}`] : [])];
  const { stdout } = await tools.run(docker(["ps", "--all", "--quiet", ...filters]), { timeoutMs: QUICK });
  const ids = stdout.split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{6,64}$/.test(l));
  if (ids.length) await tools.run(docker(["rm", "--force", "--volumes", ...ids]), { timeoutMs: QUICK });
  return ids.length;
}

/** The same, blocking. For signal handlers, where nothing async survives. */
export function removeBuildContainersSync(issueId: string): void {
  if (!ID.test(issueId)) return;
  const run = (args: string[]) =>
    execFileSync("docker", args, { env: hostEnv("docker"), timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
  const ids = run(["ps", "--all", "--quiet", "--filter", `label=${ROLE_LABEL}`, "--filter", `label=${INSTANCE_LABEL}`, "--filter", `label=${RUN_LABEL}=${issueId}`])
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f]{6,64}$/.test(l));
  if (ids.length) run(["rm", "--force", "--volumes", ...ids]);
}

/** Removes an issue's package cache volume, for when the issue is done. */
export async function removeBuildCache(issueId: string, tools: BuildTools = hostTools): Promise<void> {
  if (!ID.test(issueId)) return;
  await tools.run(docker(["volume", "rm", "--force", cacheVolume(issueId, "issue")!]), { timeoutMs: QUICK });
}

export const tailForAgent = (text: string) => text.trim().split("\n").slice(-40).join("\n").slice(-6000);

export interface BuildRequest {
  issueId: string;
  // The repo that holds the branch. A parameter: it may be a clone made for this run.
  repo: string;
  branch: string;
  // The commit to build, when the caller already knows it (the host fetched
  // the branch and holds its tip). Without it the branch is resolved here.
  commit?: string;
  settings: BuildSettings;
  // Overrides the configured network, for a run that has its own.
  network?: string;
  // Added to the build container, for a network that needs a proxy.
  env?: Record<string, string>;
  // A folder only the host writes to. Emptied first; the APK lands in it.
  outDir: string;
  log: (line: string) => void;
  signal?: AbortSignal;
  tools?: BuildTools;
}

export async function buildApk(r: BuildRequest): Promise<BuildResult> {
  const tools = r.tools ?? hostTools;
  const s = r.settings;
  const minutes = Math.round(s.deadlineMs / 60_000);
  const deadline = Date.now() + s.deadlineMs;
  // One clock for the whole build: every step gets what is left of it.
  const left = (cap = Number.POSITIVE_INFINITY) => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new BuildError("build_timeout", `The build did not finish in ${minutes} minutes.`);
    return { timeoutMs: Math.min(ms, cap), signal: r.signal };
  };
  // Turns a failed step into the answer the agent gets. `blame` says whose
  // problem a plain failure is: the branch's (failed) or this PC's (unavailable).
  const step = async <T,>(blame: "build_failed" | "build_unavailable", what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof BuildError) throw err;
      const tool = err instanceof ToolError ? err : null;
      if (tool?.reason === "abort") throw new BuildError("build_stopped", "The build was stopped because the run ended.");
      if (tool?.reason === "timeout" && Date.now() >= deadline - 1_000) {
        throw new BuildError("build_timeout", `The build did not finish in ${minutes} minutes. It stopped at: ${what}.`);
      }
      const detail = tailForAgent(tool?.output || (err as Error).message);
      if (blame === "build_failed") throw new BuildError(blame, `${what} failed:\n${detail}`);
      // Errors of the host's own steps name host folders: they go to the
      // run log for the owner, and the agent only learns which step it was.
      r.log(`build: ${what} failed: ${detail}`);
      throw new BuildError(blame, `${what} failed on this PC. The owner finds the reason in the run log.`);
    }
  };

  const name = containerName(r.issueId, randomBytes(4).toString("hex"));
  const scratch = path.join(r.outDir, "src.git");
  let started = false;
  try {
    if (!ID.test(r.issueId) || !path.isAbsolute(r.repo) || !path.isAbsolute(r.outDir)) {
      throw new BuildError("build_unavailable", "This PC's build setup is not complete.");
    }
    if (r.commit !== undefined && !isSha(r.commit)) throw new BuildError("build_unavailable", "The branch did not resolve to a commit id.");
    // A commit id is checked the same way a branch is: it must be a commit in this repo.
    const ref = r.commit ?? refFor(r.branch);
    const create = containerArgs({ name, issueId: r.issueId, settings: s, network: r.network, env: r.env });

    const user = await step("build_unavailable", "Looking up the build image", async () => {
      const found = await tools
        .run(docker(["image", "inspect", "--format", "{{json .Config.User}}", s.image]), left(QUICK))
        .catch((err) => {
          if (err instanceof ToolError && err.reason === "exit") {
            throw new BuildError("build_unavailable", `The build image ${s.image} is not on this PC yet. The owner has to build it first.`);
          }
          throw err;
        });
      return JSON.parse(found.stdout.trim() || '""') as unknown;
    });
    if (!isNonRootUser(user)) {
      throw new BuildError("build_unavailable", `The build image ${s.image} would run the build as root, so this PC will not use it.`);
    }

    const sha = await step("build_unavailable", "Reading the branch", async () => {
      const out = (await tools.run(resolveShaCommand(r.repo, ref), left(QUICK)).catch((err) => {
        // With --quiet a missing ref ends silently; any other failure talks.
        if (err instanceof ToolError && err.reason === "exit" && !err.output.trim()) {
          throw new BuildError("build_failed", `The branch ${r.branch} has no commit yet. Commit your work, then build again.`);
        }
        throw err;
      })).stdout.trim();
      if (!isSha(out)) throw new Error("git did not give a commit id");
      return out;
    });
    const objects = await step("build_unavailable", "Reading the branch", async () => {
      const dir = (await tools.run(objectsDirCommand(r.repo), left(QUICK))).stdout.trim();
      // The variable that carries it is a colon separated list.
      if (!path.isAbsolute(dir) || /[:"\n]/.test(dir)) throw new Error("git gave an object folder this PC can not use");
      // That file would make git read objects from any other repo on this PC
      // the agent names, and build them into an app it can then look at.
      if (await lstat(path.join(dir, "info", "alternates")).catch(() => null)) throw new Error("the repo borrows objects from another repo");
      return dir;
    });

    const files = await readBuildFiles(s.files);
    await rm(r.outDir, { recursive: true, force: true });
    await mkdir(r.outDir, { recursive: true, mode: 0o700 });
    await makeScratchRepo(scratch);

    await step("build_unavailable", "Starting the build container", async () => {
      // A run of this issue that died mid build may have left one behind.
      await removeBuildContainers(tools, r.issueId);
      const volume = cacheVolume(r.issueId, s.cache);
      if (volume) {
        // Made by hand so it carries the label a cleanup can look for.
        await tools.run(docker(["volume", "create", "--label", `${RUN_LABEL}=${r.issueId}`, "--label", ROLE_LABEL, "--label", INSTANCE_LABEL, volume]), left(QUICK));
      }
      // Set before the call: a container may exist even when the call fails.
      started = true;
      await tools.run(docker(create), left(QUICK));
    });

    await step("build_unavailable", "Copying the source into the build container", () =>
      tools.pipe(archiveCommand(scratch, objects, sha), unpackCommand(name), left(5 * 60_000)),
    );
    for (const f of files) {
      await step("build_unavailable", `Adding ${f.path} to the build`, () =>
        tools.run(putFileCommand(name, f.path), { ...left(QUICK), input: f.data }),
      );
    }

    for (const argv of s.commands) {
      const shown = argv.join(" ").slice(0, 200);
      r.log(`build: ${shown}`);
      await step("build_failed", `"${shown}"`, () => tools.run(stepCommand(name, s, argv), left()));
    }

    const apk = path.join(r.outDir, "app.apk");
    await step("build_failed", `Collecting the APK from ${s.apkPath}`, async () => {
      await tools.read(copyOutCommand(name, s), left(5 * 60_000), (chunks) => saveSingleFileFromTar(chunks, apk, s.maxApkBytes));
      await verifyApk(apk, s.maxApkBytes);
    });
    return { ok: true, sha, apk };
  } catch (err) {
    if (!(err instanceof BuildError)) r.log(`build: ${(err as Error).message}`);
    const known = err instanceof BuildError ? err : new BuildError("build_unavailable", "The build could not run on this PC. The owner finds the reason in the run log.");
    r.log(`build: ${known.code}: ${known.message.split("\n")[0]}`);
    return { ok: false, error: known.code, message: known.message };
  } finally {
    // Not bound to the stop signal or the deadline: this must always run.
    if (started) {
      await tools.run(docker(["rm", "--force", "--volumes", name]), { timeoutMs: QUICK }).catch((err) => {
        // With --rm the container may already be gone, which is fine.
        if (!/No such container/i.test((err as ToolError).output ?? "")) r.log(`build: could not remove ${name}: ${(err as Error).message}`);
      });
    }
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
