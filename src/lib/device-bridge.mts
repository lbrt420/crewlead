// The walkthrough's hands on the agent phone. The sandbox never gets adb or
// the host shell: it asks this small HTTP server, which listens only on the
// host side of the run's own Docker network and wants a per run token.
//
// The host builds the agent's branch itself (the sandbox has no Flutter or
// Android SDK), so a branch that changes build files is refused: Gradle and
// pub packages run code at build time, on this PC.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type Server as TcpServer } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { baseRef, config, hostPath } from "../config.mjs";
import { createWebDriver, type WebDriver } from "./web-bridge.mts";

const exec = promisify(execFile);

const phone = { sdk: "~/Android/Sdk", flutter: "~/flutter/bin/flutter", avd: "agent_phone", port: 5560, apiPort: 4000, package: "", ...config.phone };
const SDK = hostPath(phone.sdk);
const ADB = path.join(SDK, "platform-tools", "adb");
const EMULATOR = path.join(SDK, "emulator", "emulator");
const AVD = phone.avd;
const SERIAL = `emulator-${phone.port}`;
const PACKAGE = phone.package;
const BUILD_DIR = hostPath("~/.cache/crewlead/build/app");
// The app inside the phone calls this; adb reverse carries it to the bridge's
// proxy, which forwards to the backend the walker started in the sandbox.
const APP_API_PORT = phone.apiPort;

// Anything Gradle, pub or a Dart build hook reads at build time, anywhere in
// the tree: local path packages (packages/...) carry their own android/.
const BUILD_SENSITIVE = [
  /(^|\/)(android|ios|linux|macos|windows)\//,
  /^packages\//,
  /(^|\/)pubspec(_overrides)?\.(yaml|lock)$/,
  /\.gradle(\.kts)?$/,
  /(^|\/)gradle\.properties$/,
  /^hooks?\//,
  /(^|\/)build\.yaml$/,
  /^tool\//,
  /(^|\/)analysis_options\.yaml$/,
  /^l10n\.yaml$/,
  /^\.dart_tool\//,
];

const KEYS: Record<string, string> = {
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  enter: "KEYCODE_ENTER",
  tab: "KEYCODE_TAB",
  delete: "KEYCODE_DEL",
  escape: "KEYCODE_ESCAPE",
};

const adb = (args: string[], opts: { timeout?: number; encoding?: "buffer" } = {}) =>
  exec(ADB, ["-s", SERIAL, ...args], {
    timeout: opts.timeout ?? 30_000,
    maxBuffer: 32 * 1024 * 1024,
    encoding: opts.encoding ?? "utf8",
  } as never) as unknown as Promise<{ stdout: string & Buffer }>;

const git = async (repoRoot: string, args: string[]) =>
  (await exec("git", ["-C", repoRoot, ...args], { maxBuffer: 8 * 1024 * 1024 })).stdout.trim();

export interface DeviceBridge {
  url: string;
  token: string;
  // Narration lines with seconds since the recording started, for the voice over.
  narration: { at: number; text: string }[];
  recordings: string[];
  // The browser's own film and voice lines, made into a second video.
  web: { recordings: string[]; narration: { at: number; text: string }[] } | null;
  resetRecording: () => void;
  // The walker may forget to stop; the run stops it before making the video.
  stopRecording: () => Promise<void>;
  close: () => Promise<void>;
}

export interface BridgeOptions {
  issueId: string;
  repoRoot: string;
  branch: string;
  network: string;
  // Where screenshots for the report go: the sandbox worktree's report folder,
  // so the reporter agent sees them as plain files.
  reportDir: () => string | null;
  // Latest frame for the dashboard's Live tab.
  liveFile: string;
  videoDir: string;
  // Which hands this run gets: the agent phone, a browser, or both.
  phone: boolean;
  web: boolean;
  log: (line: string) => void;
}

export async function startDeviceBridge(o: BridgeOptions): Promise<DeviceBridge> {
  const token = randomBytes(18).toString("hex");
  const gateway = (
    await exec("docker", ["network", "inspect", o.network, "-f", "{{(index .IPAM.Config 0).Gateway}}"])
  ).stdout.trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(gateway)) throw new Error(`No gateway for ${o.network}`);

  const narration: { at: number; text: string }[] = [];
  const webNarration: { at: number; text: string }[] = [];
  // Voice lines go to the film of the device acted on last.
  let lastDevice: "phone" | "web" = o.phone ? "phone" : "web";
  const recordings: string[] = [];
  let recorder: { child: ChildProcess; file: string; startedAt: number } | null = null;
  let recordStart: number | null = null;
  let segment = 0;
  let proxy: TcpServer | null = null;
  let busy = Promise.resolve();

  // One request at a time: taps and builds must not interleave.
  const serial = <T,>(fn: () => Promise<T>) => {
    const next = busy.then(fn);
    busy = next.then(() => undefined, () => undefined);
    return next;
  };

  async function ensurePhone() {
    const state = await adb(["get-state"], { timeout: 5_000 }).then((r) => String(r.stdout).trim(), () => "");
    if (state === "device") return;
    o.log("bridge: booting agent_phone");
    const child = spawn(
      EMULATOR,
      ["-avd", AVD, "-port", String(phone.port), "-no-window", "-no-audio", "-no-boot-anim", "-gpu", "host", "-no-snapshot-save"],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    for (let i = 0; i < 60; i++) {
      const done = await adb(["shell", "getprop", "sys.boot_completed"], { timeout: 5_000 }).then(
        (r) => String(r.stdout).trim(),
        () => "",
      );
      if (done === "1") return;
      await new Promise((r) => setTimeout(r, 3_000));
    }
    throw new Error("agent_phone did not boot in 3 minutes");
  }

  async function sandboxIp() {
    const raw = (await exec("docker", ["network", "inspect", o.network, "-f", "{{json .Containers}}"])).stdout;
    const containers = Object.values(JSON.parse(raw) as Record<string, { Name: string; IPv4Address: string }>);
    const box = containers.find((c) => c.Name.startsWith("sandcastle-"));
    if (!box) throw new Error("The sandbox container is not on the run network");
    return box.IPv4Address.split("/")[0];
  }

  // Phone localhost:4000 -> adb reverse -> 127.0.0.1:<port> -> sandbox:4000.
  async function connectBackend() {
    const target = await sandboxIp();
    if (!proxy) {
      proxy = createTcpServer((client) => {
        const upstream = connect(APP_API_PORT, target);
        client.pipe(upstream).pipe(client);
        const end = () => {
          client.destroy();
          upstream.destroy();
        };
        client.on("error", end);
        upstream.on("error", end);
      });
      await new Promise<void>((r) => proxy!.listen(0, "127.0.0.1", r));
    }
    const port = (proxy.address() as { port: number }).port;
    await adb(["reverse", `tcp:${APP_API_PORT}`, `tcp:${port}`]);
  }

  // One phone, several runs: the first run to build holds it until it ends.
  const lockFile = path.join(path.dirname(o.liveFile), "agent-phone.lock");
  let holdsPhone = false;
  let liveTimer: NodeJS.Timeout | null = null;
  let framing = false;
  async function takePhone() {
    if (holdsPhone) return null;
    const held = await readFile(lockFile, "utf8").then((t) => JSON.parse(t) as { issueId: string; pid: number }, () => null);
    if (held && held.pid !== process.pid) {
      let alive = false;
      try {
        process.kill(held.pid, 0);
        alive = true;
      } catch {
        // Dead holder: the lock is stale.
      }
      if (alive) {
        return { ok: false, error: "phone_busy", message: `${held.issueId} is using the agent phone. Wait a few minutes and build again.` };
      }
    }
    await mkdir(path.dirname(lockFile), { recursive: true });
    // A stale lock was checked above; "wx" makes two runs racing for a free
    // phone end with exactly one holder.
    if (held) await rm(lockFile, { force: true });
    try {
      await writeFile(lockFile, JSON.stringify({ issueId: o.issueId, pid: process.pid }), { flag: "wx" });
    } catch {
      return { ok: false, error: "phone_busy", message: "Another run just took the agent phone. Wait a few minutes and build again." };
    }
    holdsPhone = true;
    // The dashboard's Live tab shows this frame, so it follows the phone even
    // between the walker's own looks.
    liveTimer = setInterval(() => {
      if (!framing) {
        framing = true;
        void screen().catch(() => {}).finally(() => (framing = false));
      }
    }, 2_000);
    return null;
  }

  async function build() {
    const busyPhone = await takePhone();
    if (busyPhone) return busyPhone;
    const sha = await git(o.repoRoot, ["rev-parse", o.branch]);
    const changed = (await git(o.repoRoot, ["diff", "--name-only", `${baseRef}...${sha}`])).split("\n").filter(Boolean);
    const risky = changed.filter((f) => BUILD_SENSITIVE.some((re) => re.test(f)));
    // A symlink would let the asset bundler copy a host file (a key, the
    // stage .env) into the app, where the walker could read it off screen.
    const raw = await git(o.repoRoot, ["diff", "--raw", "--no-renames", `${baseRef}...${sha}`]);
    const links = raw
      .split("\n")
      .filter((l) => /^:\d{6} 120000 /.test(l))
      .map((l) => l.split("\t").pop() ?? "?");
    if (links.length) {
      return {
        ok: false,
        error: "build_files_changed",
        message: `The branch adds symlinks, so this PC will not build it: ${links.join(", ")}. Mark app steps for a human.`,
      };
    }
    if (risky.length) {
      return {
        ok: false,
        error: "build_files_changed",
        message: `The branch changes build files, so this PC will not build it: ${risky.join(", ")}. Mark app steps for a human.`,
      };
    }
    await mkdir(path.dirname(BUILD_DIR), { recursive: true });
    const exists = await readFile(path.join(BUILD_DIR, ".git"), "utf8").then(() => true, () => false);
    if (!exists) await git(o.repoRoot, ["worktree", "add", "-f", "--detach", BUILD_DIR, sha]);
    else {
      await exec("git", ["-C", BUILD_DIR, "checkout", "-q", "--force", "--detach", sha]);
      await exec("git", ["-C", BUILD_DIR, "clean", "-q", "-fd", "-e", "build", "-e", ".dart_tool"]);
    }
    const flutter = hostPath(phone.flutter);
    const run = (args: string[]) =>
      exec(flutter, args, { cwd: BUILD_DIR, timeout: 900_000, maxBuffer: 32 * 1024 * 1024 });
    try {
      await run(["pub", "get"]);
      await run(["build", "apk", "--debug", `--dart-define=API_BASE_URL=http://localhost:${APP_API_PORT}`]);
    } catch (err) {
      const text = String((err as { stdout?: string; stderr?: string }).stderr || (err as Error).message);
      return { ok: false, error: "build_failed", message: text.split("\n").slice(-30).join("\n") };
    }
    await ensurePhone();
    await adb(["install", "-r", path.join(BUILD_DIR, "build", "app", "outputs", "flutter-apk", "app-debug.apk")], {
      timeout: 180_000,
    });
    await connectBackend();
    await adb(["shell", "am", "force-stop", PACKAGE]);
    await adb(["shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1"]);
    o.log(`bridge: built and launched ${sha.slice(0, 9)}`);
    return { ok: true, sha, message: `Built ${sha.slice(0, 9)}, installed and launched. The app calls the backend on port ${APP_API_PORT} in your sandbox.` };
  }

  async function screen(): Promise<Buffer> {
    const { stdout } = await adb(["exec-out", "screencap", "-p"], { encoding: "buffer" });
    const png = stdout as unknown as Buffer;
    if (lastDevice === "phone") await writeLive(png);
    return png;
  }

  // Flutter exposes its semantics to Android accessibility, so a dump lists
  // the labels and where they sit: enough to find what to tap.
  async function ui() {
    await adb(["shell", "uiautomator", "dump", "/sdcard/ui.xml"], { timeout: 20_000 });
    const xml = String((await adb(["shell", "cat", "/sdcard/ui.xml"])).stdout);
    const nodes: { text: string; x: number; y: number; clickable: boolean }[] = [];
    for (const m of xml.matchAll(/<node [^>]*>/g)) {
      const attr = (n: string) => m[0].match(new RegExp(`${n}="([^"]*)"`))?.[1] ?? "";
      const text = (attr("text") || attr("content-desc")).replace(/&#10;/g, " ").trim();
      const b = attr("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (!text || !b) continue;
      const [x1, y1, x2, y2] = b.slice(1).map(Number);
      nodes.push({ text: text.slice(0, 120), x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), clickable: attr("clickable") === "true" });
    }
    return { size: { width: 1080, height: 2400 }, nodes };
  }

  // Each recording session numbers its pulls, so a pull that finishes after
  // the session ended (or after the next walk started) is dropped.
  let session = 0;
  const pulls = new Set<Promise<void>>();

  function startSegment() {
    const remote = `/sdcard/walk-${segment}.mp4`;
    const file = path.join(o.videoDir, `segment-${String(segment).padStart(3, "0")}.mp4`);
    const mine = session;
    // screenrecord stops by itself after 180 s. The next segment starts at
    // once and the finished one is pulled in the background, so the video
    // has no gap and the narration times stay right.
    const child = spawn(ADB, ["-s", SERIAL, "shell", "screenrecord", "--bit-rate", "6000000", "--time-limit", "180", remote], {
      stdio: "ignore",
    });
    recorder = { child, file, startedAt: Date.now() };
    const index = segment;
    segment += 1;
    child.on("exit", () => {
      if (recorder?.child === child && recordStart !== null) startSegment();
      const pull = pullSegment(remote, file, mine, index);
      pulls.add(pull);
      void pull.finally(() => pulls.delete(pull));
    });
  }

  const ordered: { index: number; file: string }[] = [];
  async function pullSegment(remote: string, file: string, mine: number, index: number) {
    // Give the phone a moment to finish writing the file.
    await new Promise((r) => setTimeout(r, 1_000));
    await mkdir(o.videoDir, { recursive: true });
    const ok = await adb(["pull", remote, file], { timeout: 180_000 }).then(
      () => true,
      () => (o.log(`bridge: could not pull ${remote}`), false),
    );
    await adb(["shell", "rm", "-f", remote]).catch(() => {});
    if (!ok || mine !== session) return;
    ordered.push({ index, file });
    ordered.sort((a, b) => a.index - b.index);
    recordings.splice(0, recordings.length, ...ordered.map((x) => x.file));
  }

  async function stopRecording() {
    const r = recorder;
    recordStart = null;
    recorder = null;
    if (r) {
      // SIGINT to the on device screenrecord lets it finish the mp4 cleanly.
      await adb(["shell", "pkill", "-INT", "screenrecord"]).catch(() => {});
      await new Promise<void>((done) => {
        if (r.child.exitCode !== null) return done();
        r.child.once("exit", () => done());
        setTimeout(done, 10_000);
      });
    }
    // The last segment's pull must land before the video is made.
    while (pulls.size) await Promise.allSettled([...pulls]);
  }

  // A new walk starts a new session: earlier footage does not belong to it.
  function resetRecording() {
    session += 1;
    ordered.length = 0;
    recordings.length = 0;
    narration.length = 0;
  }

  async function saveShot(name: string, png: Buffer) {
    const dir = o.reportDir();
    if (!dir) throw new Error("No report folder yet");
    await mkdir(dir, { recursive: true });
    // The folder lives in the agent's worktree: a symlink there must not make
    // the host write somewhere else.
    const real = await realpath(dir);
    const root = await realpath(path.dirname(dir));
    if (path.dirname(real) !== root) throw new Error("bad_report_dir");
    await writeFile(path.join(dir, `shot-${name}.png`), png);
    return `shot-${name}.png`;
  }

  async function writeLive(png: Buffer) {
    await mkdir(path.dirname(o.liveFile), { recursive: true });
    await writeFile(`${o.liveFile}.tmp`, png);
    await rename(`${o.liveFile}.tmp`, o.liveFile);
  }

  const web: WebDriver | null = o.web
    ? createWebDriver({
        issueId: o.issueId,
        sandboxIp,
        reportShot: saveShot,
        // Only while the browser is the device in use, so the Live tab
        // follows whatever the walker is doing.
        onFrame: (png) => {
          if (lastDevice === "web") void writeLive(png).catch(() => {});
        },
        videoDir: o.videoDir,
        log: o.log,
      })
    : null;

  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64 * 1024) throw new Error("Body too large");
    }
    return raw ? JSON.parse(raw) : {};
  }

  const num = (v: unknown, max: number) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`Bad coordinate ${String(v)}`);
    return Math.round(n);
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    const url = new URL(req.url ?? "/", "http://bridge");
    const route = `${req.method} ${url.pathname}`;
    if (url.pathname.startsWith("/web/")) {
      if (!web) return send(404, { error: "no_browser", message: "This run has no browser: its scope has no web part." });
      lastDevice = "web";
      try {
        const answer = await serial(() => web.handle(route, () => body(req)));
        if (!answer) return send(404, { error: "not_found" });
        if (answer.png) {
          res.writeHead(200, { "content-type": "image/png" });
          return res.end(answer.png);
        }
        return send(answer.status, answer.json);
      } catch (err) {
        return send(500, { error: "failed", message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (route === "POST /narrate") {
      const b = await body(req).catch(() => ({}) as Record<string, unknown>);
      const text = String(b.text ?? "").trim().slice(0, 400);
      if (!text) return send(400, { error: "bad_text" });
      const device = b.device === "web" || b.device === "phone" ? b.device : lastDevice;
      const start = device === "web" ? web?.recordStart() ?? null : recordStart;
      if (start === null) return send(409, { error: "not_recording", message: `The ${device} is not recording.` });
      (device === "web" ? webNarration : narration).push({ at: (Date.now() - start) / 1000, text });
      return send(200, { ok: true, device });
    }
    if (!o.phone) return send(404, { error: "no_phone", message: "This run has no phone: its scope has no app part." });
    lastDevice = "phone";
    // Only the run that built on the phone may drive, film or read it.
    if (route !== "POST /app/build" && !holdsPhone) {
      return send(409, { error: "phone_not_ready", message: "Build the app first with POST /app/build. If it said phone_busy, mark app steps for a human." });
    }
    try {
      switch (route) {
        case "POST /app/build":
          return send(200, await serial(build));
        case "POST /app/restart":
          return send(
            200,
            await serial(async () => {
              await adb(["shell", "am", "force-stop", PACKAGE]);
              await adb(["shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1"]);
              return { ok: true };
            }),
          );
        case "GET /screen": {
          const png = await serial(screen);
          res.writeHead(200, { "content-type": "image/png" });
          return res.end(png);
        }
        case "GET /ui":
          return send(200, await serial(ui));
        case "POST /tap": {
          const b = await body(req);
          await serial(() => adb(["shell", "input", "tap", String(num(b.x, 1080)), String(num(b.y, 2400))]));
          return send(200, { ok: true });
        }
        case "POST /swipe": {
          const b = await body(req);
          const ms = String(num(b.ms ?? 300, 5000));
          await serial(() =>
            adb(["shell", "input", "swipe", String(num(b.x1, 1080)), String(num(b.y1, 2400)), String(num(b.x2, 1080)), String(num(b.y2, 2400)), ms]),
          );
          return send(200, { ok: true });
        }
        case "POST /text": {
          const b = await body(req);
          const text = String(b.text ?? "");
          if (!text || text.length > 500) return send(400, { error: "bad_text" });
          // input text needs spaces as %s and shell specials escaped.
          const safe = text.replace(/[^\w@.\-+:,/ ]/g, "").replace(/ /g, "%s");
          await serial(() => adb(["shell", "input", "text", safe]));
          return send(200, { ok: true, typed: safe.replace(/%s/g, " ") });
        }
        case "POST /key": {
          const b = await body(req);
          const key = KEYS[String(b.key)];
          if (!key) return send(400, { error: "bad_key", keys: Object.keys(KEYS) });
          await serial(() => adb(["shell", "input", "keyevent", key]));
          return send(200, { ok: true });
        }
        case "POST /shot": {
          const b = await body(req);
          const name = String(b.name ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
          if (!name) return send(400, { error: "bad_name" });
          const file = await saveShot(name, await serial(screen));
          return send(200, { ok: true, file });
        }
        case "POST /record/start":
          if (!recorder) {
            recordStart = Date.now();
            startSegment();
          }
          return send(200, { ok: true });
        case "POST /record/stop":
          await stopRecording();
          return send(200, { ok: true, segments: recordings.length });
        default:
          return send(404, { error: "not_found" });
      }
    } catch (err) {
      return send(500, { error: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }

  const server: Server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server.listen(0, gateway, r));
  const port = (server.address() as { port: number }).port;
  o.log(`bridge: listening on ${gateway}:${port}`);

  return {
    url: `http://${gateway}:${port}`,
    token,
    narration,
    recordings,
    web: web ? { recordings: web.recordings, narration: webNarration } : null,
    resetRecording: () => {
      resetRecording();
      web?.resetRecording();
      webNarration.length = 0;
    },
    stopRecording: async () => {
      await Promise.all([stopRecording(), web?.stopRecording()]);
    },
    close: async () => {
      if (liveTimer) clearInterval(liveTimer);
      await web?.close().catch(() => {});
      await stopRecording().catch(() => {});
      if (holdsPhone) {
        await adb(["reverse", "--remove-all"]).catch(() => {});
        await adb(["shell", "am", "force-stop", PACKAGE]).catch(() => {});
        await rm(lockFile, { force: true });
      }
      await new Promise((r) => server.close(r));
      if (proxy) await new Promise((r) => proxy!.close(r));
    },
  };
}
