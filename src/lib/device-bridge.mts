// The walkthrough's hands on the agent phone. The sandbox never gets adb or
// the host shell: it asks this small HTTP server, which listens only on the
// host side of the run's own Docker network and wants a per run token.
//
// The app is built from the agent's branch, but never on the host: Gradle and
// pub packages run code at build time. A throwaway container builds it (see
// app-build.mts) and the host only installs the APK that comes out.
//
// The phone is one emulator for the whole dashboard. A run waits in line for
// it (phone-queue.mts), gets it fresh from the clean baseline, and its end is
// the end of that emulator process (phone.mts).

import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type Socket, type Server as TcpServer } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { config, dataDir, hostPath } from "../config.mts";
import { buildApk, removeBuildContainersSync, resolveBuildSettings } from "./app-build.mts";
import { bearerOk, inSubnet, phoneInput, SCREEN, shotName } from "./bridge-commands.mts";
import { hostEnv } from "./host-env.mts";
import { PhoneError, PhoneSession, resolvePhoneSettings, type PhoneSettings } from "./phone.mts";
import { PhoneQueue, readQueueSync } from "./phone-queue.mts";
import { writeIntoAgentDir } from "./safe-write.mts";
import { createWebDriver, type WebDriver } from "./web-bridge.mts";

const exec = promisify(execFile);

const DOCKER_ENV = hostEnv("docker");

const docker = async (args: string[]) => (await exec("docker", args, { env: DOCKER_ENV, timeout: 30_000 })).stdout;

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
  /**
   * Waits in line for the phone, then starts it from the clean baseline.
   * Before each walkthrough. When the answer is not ok the walk goes on
   * without a phone, and the agent's build call gets the reason.
   */
  takePhone: (o: { onWait?: (holder: string, ahead: number) => void; shouldStop?: () => boolean }) => Promise<PhoneTurn>;
  /** Ends this run's time with the phone: the emulator stops and the next run in line gets a fresh one. */
  givePhone: () => Promise<void>;
  close: () => Promise<void>;
  // The same for a signal handler, where nothing async survives: the phone,
  // its port forward and a running build must not outlive a stopped run.
  closeSync: () => void;
  /**
   * The run's agents are done and the owner takes the phone over. Opens a
   * unix socket at `socket` for the dashboard and returns a new secret. The
   * old one is dropped and the network side answers nobody from then on, so
   * nothing left running in the sandbox can watch or touch the phone while
   * the owner uses it. Builds are off.
   */
  handToOwner: (socket: string) => Promise<string>;
  /** Whether this run has a running phone right now. */
  phoneRunning: () => boolean;
  /** The time of the last request that used the phone. */
  lastUse: () => number;
  /** How many other runs are in line for the phone. */
  waiting: () => number;
}

export type PhoneTurn = { ok: true; waitedMs: number } | { ok: false; reason: "busy" | "stopped" | "unavailable"; message: string; waitedMs: number };

export interface BridgeOptions {
  issueId: string;
  // The repo the build reads the commit from: the owner's, never a run's
  // clone, whose `.git` the agent can write to.
  repoRoot: string;
  branch: string;
  // Brings the agent's commits into `repoRoot` and returns the one to build,
  // or null when the branch has none yet. May throw with a message for the
  // agent. Without it the branch is built as `repoRoot` has it.
  commitToBuild?: () => Promise<string | null>;
  network: string;
  // The Docker network the app build may use to fetch packages. Without it
  // the build uses "phone.buildNetwork" from the config, by default bridge.
  buildNetwork?: string;
  // Variables for the build container, such as the proxy of `buildNetwork`.
  buildEnv?: Record<string, string>;
  // Where screenshots for the report go: the sandbox worktree's report folder,
  // so the reporter agent sees them as plain files. It must sit directly in
  // the worktree root: only that last part is checked for planted links.
  reportDir: () => string | null;
  // Latest frame for the dashboard's Live tab.
  liveFile: string;
  // <dataDir>/phone: the line for the phone, its sockets and logs.
  phoneDir: string;
  videoDir: string;
  // Which hands this run gets: the agent phone, a browser, or both.
  phone: boolean;
  web: boolean;
  log: (line: string) => void;
}

export async function startDeviceBridge(o: BridgeOptions): Promise<DeviceBridge> {
  let token = randomBytes(18).toString("hex");
  let ownerOnly = false;
  let ownerServer: { server: Server; socket: string } | null = null;
  let lastUse = Date.now();
  // A config mistake should stop the run at its start, not at the first build.
  const phone: PhoneSettings | null = o.phone ? resolvePhoneSettings(config.phone, hostPath) : null;
  const buildSettings = phone ? resolveBuildSettings(config.phone, { apiPort: phone.apiPort, expand: hostPath }) : null;
  const PACKAGE = phone?.package ?? "";
  const APP_API_PORT = phone?.apiPort ?? 0;
  const [gateway, subnet] = (await docker(["network", "inspect", o.network, "-f", "{{(index .IPAM.Config 0).Gateway}} {{(index .IPAM.Config 0).Subnet}}"])).trim().split(" ");
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(gateway ?? "") || !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(subnet ?? "")) throw new Error(`No gateway for ${o.network}`);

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
  let building: AbortController | null = null;
  let closing = false;

  // One request at a time: taps and builds must not interleave.
  const inLine = <T,>(fn: () => Promise<T>) => {
    const next = busy.then(fn);
    busy = next.then(() => undefined, () => undefined);
    return next;
  };

  const queue = new PhoneQueue(path.join(o.phoneDir, "queue"));
  let session: PhoneSession | null = null;
  // Why this run has no phone right now, for the agent's build call.
  let noPhone: { error: "phone_busy" | "build_unavailable"; message: string } = {
    error: "build_unavailable",
    message: "The phone is not ready yet. Wait a moment and build again.",
  };
  const adb: PhoneSession["adb"] = (args, opts) => {
    if (!session?.running || giving) return Promise.reject(new PhoneError("The phone is not running"));
    return session.adb(args, opts);
  };

  async function sandboxIp() {
    const raw = await docker(["network", "inspect", o.network, "-f", "{{json .Containers}}"]);
    const containers = Object.values(JSON.parse(raw) as Record<string, { Name: string; IPv4Address: string }>);
    const box = containers.find((c) => c.Name.startsWith("sandcastle-"));
    if (!box) throw new Error("The sandbox container is not on the run network");
    return box.IPv4Address.split("/")[0];
  }

  // Phone localhost:<api port> -> adb reverse -> this proxy -> sandbox:<api port>.
  // In the namespace the proxy is a unix socket: the phone's side has no
  // network that could reach a port of this computer.
  async function connectBackend(mine: PhoneSession) {
    const target = await sandboxIp();
    // The turn may have ended while Docker answered.
    if (session !== mine || giving) throw new PhoneError("The phone is not running");
    const sock = mine.backendSocket;
    if (!proxy) {
      proxy = createTcpServer((client) => {
        const upstream = connect(APP_API_PORT, target);
        client.pipe(upstream).pipe(client);
        const end = () => {
          client.destroy();
          upstream.destroy();
          proxySockets.delete(client);
          proxySockets.delete(upstream);
        };
        proxySockets.add(client).add(upstream);
        client.on("error", end).on("close", end);
        upstream.on("error", end).on("close", end);
      });
      if (sock) rmSync(sock, { force: true });
      await new Promise<void>((resolve, reject) => {
        proxy!.once("error", reject);
        if (sock) proxy!.listen(sock, resolve);
        else proxy!.listen(0, "127.0.0.1", resolve);
      });
    }
    const to = sock ? `localfilesystem:${sock}` : `tcp:${(proxy.address() as { port: number }).port}`;
    await adb(["reverse", `tcp:${APP_API_PORT}`, to]);
  }

  let liveTimer: NodeJS.Timeout | null = null;
  let framing = false;
  let taking: Promise<PhoneTurn> | null = null;
  // From the first line of givePhone to its last: nothing new may start on the phone.
  let giving = false;
  // The session from before its start to after its stop, so that the hard
  // stop finds an emulator that is still booting or already on its way out.
  let live: PhoneSession | null = null;
  const proxySockets = new Set<Socket>();

  // An app that keeps a connection open must not keep the phone.
  async function closeProxy() {
    const old = proxy;
    proxy = null;
    for (const s of proxySockets) s.destroy();
    proxySockets.clear();
    if (old) await new Promise((r) => old.close(r));
  }

  async function takePhone(t: Parameters<DeviceBridge["takePhone"]>[0]): Promise<PhoneTurn> {
    if (!phone) return { ok: false, reason: "unavailable", message: "This run has no phone.", waitedMs: 0 };
    if (session?.running && !giving) return { ok: true, waitedMs: 0 };
    const turn = await queue.acquire({ runId: o.issueId, waitMs: phone.waitMs, onWait: t.onWait, shouldStop: () => closing || Boolean(t.shouldStop?.()) });
    if (!turn.ok) {
      const minutes = Math.round(phone.waitMs / 60_000);
      const message = turn.reason === "stopped"
        ? "The run ended while it waited for the phone."
        : `The phone was in use by ${turn.holder ?? "another run"} for the whole wait of ${minutes} minutes ("phone.waitMinutes"). Mark the app steps for a human.`;
      noPhone = { error: "phone_busy", message };
      return { ok: false, reason: turn.reason === "stopped" ? "stopped" : "busy", message, waitedMs: turn.waitedMs };
    }
    const next = new PhoneSession({ settings: phone, dir: o.phoneDir, runId: o.issueId, log: o.log });
    live = next;
    try {
      await next.start(() => closing || Boolean(t.shouldStop?.()));
    } catch (err) {
      await next.stop().catch(() => {});
      live = null;
      await queue.release();
      const message = err instanceof Error ? err.message : String(err);
      o.log(`bridge: the phone could not be started: ${message}`);
      // The reason names folders of this computer, so the agent only learns that the owner has it.
      noPhone = { error: "build_unavailable", message: "This PC's phone could not be started. The owner finds the reason in the run log. Mark the app steps for a human." };
      return { ok: false, reason: closing ? "stopped" : "unavailable", message, waitedMs: turn.waitedMs };
    }
    session = next;
    // The dashboard's Live tab shows this frame, so it follows the phone even
    // between the walker's own looks.
    liveTimer = setInterval(() => {
      if (!framing && session?.running) {
        framing = true;
        void screen().catch(() => {}).finally(() => (framing = false));
      }
    }, 2_000);
    return { ok: true, waitedMs: turn.waitedMs };
  }

  let givingBack: Promise<void> | null = null;
  const givePhone = () => (givingBack ??= giveBack().finally(() => (givingBack = null)));

  async function giveBack() {
    // First of all: from here on every phone route and every build step is refused.
    giving = true;
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
    const mine = session;
    try {
      // A build still running is stopped, and its container removed. One
      // that has not reached its container yet sees `giving` and ends.
      building?.abort();
      await busy;
      await stopRecording().catch(() => {});
      noPhone = { error: "build_unavailable", message: "This run's turn with the phone is over." };
      await closeProxy();
      // The emulator ends here, and with it the app, its data, the forwards and
      // the clipboard. Only then may the next run in line start its own.
      await mine?.stop().catch((err) => o.log(`bridge: stopping the phone failed: ${err instanceof Error ? err.message : String(err)}`));
    } finally {
      if (session === mine) session = null;
      if (live === mine) live = null;
      await queue.release().finally(() => (giving = false));
    }
  }

  const userPackages = async () => (session ? session.userPackages() : new Set<string>());

  async function build() {
    // A build that waited in line behind another must not start during close.
    if (closing) return { ok: false, error: "build_stopped", message: "The build was stopped because the run ended." };
    const mine = session;
    if (!mine?.running || giving || !(await queue.holds())) return { ok: false, ...noPhone };
    // After every wait: the turn may be over, or already be the next one.
    const over = () => giving || session !== mine || !mine.running;
    if (!buildSettings) {
      return { ok: false, error: "build_unavailable", message: "The branch is not ready to build yet. Wait a moment and build again." };
    }
    let commit: string | undefined;
    if (o.commitToBuild) {
      try {
        const tip = await o.commitToBuild();
        if (!tip) return { ok: false, error: "build_failed", message: `The branch ${o.branch} has no commit yet. Commit your work, then build again.` };
        commit = tip;
      } catch (err) {
        o.log(`bridge: the branch could not be brought out to build: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, error: "build_failed", message: err instanceof Error ? err.message : String(err) };
      }
    }
    // Under the data folder, which no sandbox mounts: the agent can not reach
    // the APK between the checks and the install.
    const outDir = path.join(dataDir, "build", o.issueId);
    if (over()) return { ok: false, ...noPhone };
    building = new AbortController();
    // Close may have come while this waited for the phone.
    if (closing) building.abort();
    try {
      const built = await buildApk({
        issueId: o.issueId,
        repo: o.repoRoot,
        branch: o.branch,
        commit,
        settings: buildSettings,
        network: o.buildNetwork,
        env: o.buildEnv,
        outDir,
        signal: building.signal,
        log: (line) => o.log(`bridge: ${line}`),
      });
      if (!built.ok) return built;
      if (building.signal.aborted) return { ok: false, error: "build_stopped", message: "The build was stopped because the run ended." };
      // The run's turn may have ended while the container built.
      if (over()) return { ok: false, ...noPhone };
      // Every build container signs with a new debug key, and Android refuses
      // an update signed by another key. So the app of an earlier build of
      // this same walk goes first.
      await adb(["uninstall", PACKAGE], { timeout: 60_000 }).catch(() => {});
      const before = await userPackages();
      if (over()) return { ok: false, ...noPhone };
      await adb(["install", built.apk], { timeout: 180_000 });
      // The branch decides the APK's package name. Anything but the
      // configured app must not stay on the phone for later runs.
      const after = await userPackages();
      const strays = [...after].filter((p) => p !== PACKAGE && !before.has(p));
      for (const p of strays) await adb(["uninstall", p], { timeout: 60_000 }).catch(() => {});
      if (strays.length || !after.has(PACKAGE)) {
        return { ok: false, error: "build_failed", message: `The build made an app that is not ${PACKAGE}, so it was not kept on the phone. Do not change the app's package name.` };
      }
      await connectBackend(mine);
      await adb(["shell", "am", "force-stop", PACKAGE]);
      await adb(["shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1"]);
      const short = built.sha.slice(0, 9);
      o.log(`bridge: built and launched ${short}`);
      return { ok: true, sha: built.sha, message: `Built ${short}, installed fresh and launched. The app calls the backend on port ${APP_API_PORT} in your sandbox.` };
    } finally {
      building = null;
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function screen(): Promise<Buffer> {
    const { stdout } = await adb(["exec-out", "screencap", "-p"], { encoding: "buffer" });
    const png = stdout as unknown as Buffer;
    // The live frame is for the dashboard: it must never fail the walker's look.
    if (lastDevice === "phone") await writeLive(png).catch(() => {});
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
    return { size: SCREEN, nodes };
  }

  // Each recording session numbers its pulls, so a pull that finishes after
  // the session ended (or after the next walk started) is dropped.
  let filming = 0;
  const pulls = new Set<Promise<void>>();

  function startSegment() {
    const remote = `/sdcard/walk-${segment}.mp4`;
    const file = path.join(o.videoDir, `segment-${String(segment).padStart(3, "0")}.mp4`);
    const mine = filming;
    // screenrecord stops by itself after 180 s. The next segment starts at
    // once and the finished one is pulled in the background, so the video
    // has no gap and the narration times stay right.
    const child = session!.spawnAdb(["shell", "screenrecord", "--bit-rate", "6000000", "--time-limit", "180", remote]);
    recorder = { child, file, startedAt: Date.now() };
    const index = segment;
    segment += 1;
    child.on("exit", () => {
      if (recorder?.child === child && recordStart !== null && session?.running) startSegment();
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
    if (!ok || mine !== filming) return;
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
    filming += 1;
    ordered.length = 0;
    recordings.length = 0;
    narration.length = 0;
  }

  async function saveShot(name: string, png: Buffer) {
    const dir = o.reportDir();
    if (!dir) throw new Error("No report folder yet");
    // The folder lives in the agent's worktree, so a link planted there (the
    // folder or the file name) must never make the host write somewhere else.
    await writeIntoAgentDir(dir, `shot-${name}.png`, png);
    return `shot-${name}.png`;
  }

  let liveSeq = 0;
  async function writeLive(png: Buffer) {
    await mkdir(path.dirname(o.liveFile), { recursive: true });
    // The timer's frame and the walker's own look can come at the same time.
    const temp = `${o.liveFile}.${(liveSeq += 1)}.tmp`;
    await writeFile(temp, png);
    await rename(temp, o.liveFile).catch(async (err) => {
      await rm(temp, { force: true });
      throw err;
    });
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
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    // "null" and "7" are JSON too, and reading a field of null throws.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Send a JSON object");
    return parsed as Record<string, unknown>;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, fromOwner = false) {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    // Two locks: the caller sits on this run's own network, and it knows this run's secret.
    // The owner's side is a unix socket in a folder only the owner can enter.
    // Once it is open the network side is shut: the agents' time is over.
    if (fromOwner ? !ownerOnly : ownerOnly || !inSubnet(req.socket.remoteAddress, subnet)) return send(403, { error: "forbidden" });
    if (!bearerOk(req.headers.authorization, token)) return send(401, { error: "unauthorized" });
    const url = new URL(req.url ?? "/", "http://bridge");
    const route = `${req.method} ${url.pathname}`;
    // The dashboard asks for the screen every second while its tab is open.
    // Only a touch counts as use, or an open tab would keep the phone forever.
    if (route !== "GET /screen") lastUse = Date.now();
    // A request let in before the owner took over must not act after it: its
    // body may arrive late, and it may wait in line behind other requests.
    const serial = <T,>(fn: () => Promise<T>) =>
      inLine(() => {
        if (!fromOwner && ownerOnly) throw new PhoneError("This run is over.");
        return fn();
      });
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
    // Only the run whose turn it is may drive, film or read the phone.
    if (route !== "POST /app/build" && (!session?.running || giving)) {
      return send(409, { error: "phone_not_ready", message: noPhone.error === "phone_busy" ? noPhone.message : "This run does not have the phone right now. Mark app steps for a human." });
    }
    try {
      const input = phoneInput(route, route === "POST /tap" || route === "POST /swipe" || route === "POST /text" || route === "POST /key" ? await body(req) : {});
      if (input) {
        if (!input.ok) return send(400, input);
        await serial(() => adb(["shell", ...input.shell]));
        return send(200, input.answer);
      }
      switch (route) {
        case "POST /app/build":
          // The owner looks at what the run checked, not at a new build.
          if (ownerOnly) return send(409, { error: "build_unavailable", message: "This run is over." });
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
        case "POST /shot": {
          const b = await body(req);
          const name = shotName(b.name);
          if (!name) return send(400, { error: "bad_name" });
          const file = await saveShot(name, await serial(screen));
          return send(200, { ok: true, file });
        }
        case "POST /record/start":
          if (!recorder && session?.running) {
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

  const server: Server = createServer((req, res) => {
    // A throw outside the route's own try must not take the run down.
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad_request" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, gateway, r));
  const port = (server.address() as { port: number }).port;
  o.log(`bridge: listening on ${gateway}:${port}`);

  return {
    url: `http://${gateway}:${port}`,
    // The first secret, for the sandbox. `handToOwner` replaces it.
    token,
    handToOwner: async (socket) => {
      ownerOnly = true;
      token = randomBytes(18).toString("hex");
      lastUse = Date.now();
      // The network side is over: no new caller, and none that is still sending.
      server.closeAllConnections();
      server.close();
      await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
      rmSync(socket, { force: true });
      const mine = createServer((req, res) => {
        handle(req, res, true).catch(() => {
          if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "bad_request" }));
        });
      });
      await new Promise<void>((resolve, reject) => {
        mine.once("error", reject);
        mine.listen(socket, resolve);
      });
      ownerServer = { server: mine, socket };
      return token;
    },
    phoneRunning: () => Boolean(session?.running) && !giving,
    lastUse: () => lastUse,
    waiting: () => readQueueSync(path.join(o.phoneDir, "queue")).waiting.length,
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
    takePhone: (t) => {
      // One at a time: a second call waits for the first and gets its answer.
      taking ??= takePhone(t).finally(() => (taking = null));
      return taking;
    },
    givePhone,
    close: async () => {
      closing = true;
      await taking?.catch(() => {});
      await givePhone();
      await web?.close().catch(() => {});
      if (ownerServer) {
        const { server: mine, socket } = ownerServer;
        ownerServer = null;
        mine.closeAllConnections();
        await new Promise((r) => mine.close(r));
        rmSync(socket, { force: true });
      }
      await new Promise((r) => server.close(r));
    },
    closeSync: () => {
      if (liveTimer) clearInterval(liveTimer);
      if (ownerServer) rmSync(ownerServer.socket, { force: true });
      closing = true;
      building?.abort();
      const quiet = (what: string, fn: () => void) => {
        try {
          fn();
        } catch (err) {
          // Each step is tried alone: one that fails must not keep the rest.
          o.log(`bridge: ${what} failed while stopping: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
        }
      };
      // The abort above only reaches the docker client. The container goes here.
      if (o.phone) quiet("removing the build container", () => removeBuildContainersSync(o.issueId));
      recorder?.child.kill("SIGKILL");
      // Chrome goes with this process: puppeteer kills it when the process exits.
      // The emulator goes whole, so there is no forward or app left to undo.
      quiet("stopping the phone", () => (live ?? session)?.stopSync());
      quiet("giving the phone back", () => queue.releaseSync());
    },
  };
}
