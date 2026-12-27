// Makes the agent phone's clean baseline, once (and again after an emulator or
// system image update):
//
//   npm run phone:prepare -- --from <an existing virtual device>
//
// It wipes the phone named in "phone.avd", boots it cold, switches animations
// off, and saves the snapshot every run starts from. With --from the virtual
// device is made first, as a copy of another one's definition (its hardware
// and system image, none of its data). A device that crewlead did not prepare
// before is only wiped with --reset.
//
// The whole boot runs where a run's phone runs: in a network namespace, unless
// the config accepts the unsafe mode. See docs/phone.md.

import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { config, dataDir, hostPath } from "./config.mts";
import { hostEnv } from "./lib/host-env.mts";
import {
  adbPath, androidEnv, avdDir, BASELINE_FILE, BASELINE_SNAPSHOT, clearStaleLocks, emulatorArgs, emulatorPath, emulatorsOf, killRecordedEmulator, isolationProblem, MARKER_PROP, netnsWrap, newMarker,
  PhoneSession, resolvePhoneSettings, UNSAFE_FLAG, type Baseline, type PhoneSettings,
} from "./lib/phone.mts";
import { PhoneQueue } from "./lib/phone-queue.mts";

const exec = promisify(execFile);
const MADE_FILE = "crewlead-made";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flag = (name: string) => process.argv.includes(`--${name}`);
const value = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const say = (line: string) => console.log(line);

function fail(message: string): never {
  console.error(`\n${message}`);
  process.exit(1);
}

/**
 * The boot itself. Runs inside the namespace, where the emulator's console and
 * a plain adb server are on the loopback, so the stock tools work as they are.
 * Prints one JSON line with what the outer part needs.
 */
async function bootAndSave(s: PhoneSettings, logDir: string): Promise<void> {
  const serial = `emulator-${s.port}`;
  const env = hostEnv("adb", androidEnv(s));
  const adb = (args: string[], timeout = 30_000) => exec(adbPath(s), ["-s", serial, ...args], { env, timeout }).then((r) => r.stdout.trim());
  const out = openSync(path.join(logDir, "prepare-emulator.log"), "w", 0o600);
  const started = Date.now();
  const child = spawn(emulatorPath(s), emulatorArgs(s, "prepare"), { stdio: ["ignore", out, out], env: hostEnv("emulator", androidEnv(s)) });
  closeSync(out);
  const ended = new Promise<void>((r) => child.once("exit", () => r()));
  try {
    for (;;) {
      if (child.exitCode !== null) throw new Error(`The emulator ended while booting. See ${path.join(logDir, "prepare-emulator.log")}`);
      if (Date.now() - started > Math.max(s.bootMs, 300_000)) throw new Error("The phone did not boot in time");
      if ((await adb(["shell", "getprop", "sys.boot_completed"], 5_000).catch(() => "")) === "1") break;
      await sleep(1_000);
    }
    const bootMs = Date.now() - started;
    // A first boot goes on working for a while (setup of the system apps). A
    // snapshot taken in the middle of that starts every run in the middle of it.
    for (let quiet = 0; quiet < 3; ) {
      await sleep(5_000);
      const focus = await adb(["shell", "dumpsys", "window"], 20_000).then((t) => /mCurrentFocus=.*[Ll]auncher/.test(t), () => false);
      quiet = focus ? quiet + 1 : 0;
      if (Date.now() - started > 600_000) throw new Error("The phone did not reach its home screen");
    }
    for (const scale of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) {
      await adb(["shell", "settings", "put", "global", scale, "0"]);
    }
    await adb(["shell", "settings", "put", "system", "screen_off_timeout", "2147483647"]);
    await adb(["shell", "locksettings", "set-disabled", "true"]).catch(() => "");
    const marker = newMarker();
    await adb(["shell", "setprop", MARKER_PROP, marker]);
    const packages = (await adb(["shell", "pm", "list", "packages", "-3"])).split("\n").map((l) => l.trim().replace(/^package:/, "")).filter((l) => /^[\w.]+$/.test(l));
    await sleep(3_000);
    const saved = await adb(["emu", "avd", "snapshot", "save", BASELINE_SNAPSHOT], 180_000);
    if (!/^OK/m.test(saved)) throw new Error(`The emulator did not save the snapshot: ${saved.split("\n")[0]}`);
    await adb(["emu", "kill"]).catch(() => "");
    await Promise.race([ended, sleep(60_000)]);
    console.log(JSON.stringify({ marker, packages, bootMs }));
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

if (!config.phone) fail('config.json has no "phone" block. Add one first (see docs/phone.md).');
let settings: PhoneSettings;
try {
  settings = resolvePhoneSettings(config.phone, hostPath);
} catch (err) {
  fail((err as Error).message);
}
const phoneDir = path.join(dataDir, "phone");

if (flag("inside")) {
  await bootAndSave(settings, phoneDir).catch((err) => fail((err as Error).message));
  process.exit(0);
}

for (const [what, file] of [["adb", adbPath(settings)], ["The emulator", emulatorPath(settings)]] as const) {
  if (!existsSync(file)) fail(`${what} is not at ${file}. Set "phone.sdk" to your Android SDK.`);
}
if (settings.isolation === "netns") {
  const problem = await isolationProblem();
  if (problem) fail(`${problem}.\nThe phone runs in a network namespace so the app on it can not reach this computer. See docs/phone.md ("If the namespace can not be made").`);
} else {
  say(`WARNING: "phone.${UNSAFE_FLAG}" is on. The phone will share this computer's network: the app on it can reach every local service, your LAN and the internet.`);
}

const dir = avdDir(settings);
const ini = path.join(settings.avdHome, `${settings.avd}.ini`);
const from = value("from");
if (!existsSync(ini)) {
  if (!from) fail(`There is no virtual device "${settings.avd}" yet. Name one to copy the hardware and system image from:\n  npm run phone:prepare -- --from <device>\nYour devices: ${(await exec(emulatorPath(settings), ["-list-avds"], { env: hostEnv("emulator", androidEnv(settings)) }).then((r) => r.stdout.trim().split("\n").join(", "), () => "(could not be listed)"))}`);
  if (!/^[A-Za-z0-9][\w.-]{0,60}$/.test(from)) fail("--from must be the name of a virtual device");
  const source = avdDir({ ...settings, avd: from });
  const definition = await readFile(path.join(source, "config.ini"), "utf8").catch(() => null);
  if (definition === null) fail(`There is no virtual device "${from}" in ${settings.avdHome}.`);
  const target = /^target=(.+)$/m.exec(await readFile(path.join(settings.avdHome, `${from}.ini`), "utf8").catch(() => ""))?.[1] ?? "";
  await mkdir(dir, { recursive: true });
  // Only the definition: the copy starts with no data of the device it came from.
  await writeFile(path.join(dir, "config.ini"), definition);
  // So a prepare that fails later can be run again without --reset.
  await writeFile(path.join(dir, MADE_FILE), "Made by crewlead's phone:prepare. Safe to wipe.\n");
  await writeFile(ini, `avd.ini.encoding=UTF-8\npath=${dir}\npath.rel=avd/${settings.avd}.avd\n${target ? `target=${target}\n` : ""}`);
  say(`Made the virtual device "${settings.avd}" from the definition of "${from}".`);
} else if (!existsSync(path.join(dir, BASELINE_FILE)) && !existsSync(path.join(dir, MADE_FILE)) && existsSync(path.join(dir, "userdata-qemu.img")) && !flag("reset")) {
  fail(`The virtual device "${settings.avd}" exists and was not prepared by crewlead. Preparing it wipes everything on it.\nRun again with --reset if nothing on it matters, or set "phone.avd" to a new name and use --from.`);
}

// Through the same line as the runs, so the phone is never wiped under one.
const queue = new PhoneQueue(path.join(phoneDir, "queue"));
const turn = await queue.acquire({ runId: "PREPARE", waitMs: 0 });
if (!turn.ok) fail(`The phone is in use by ${turn.holder}. Try again when that run's walkthrough is over.`);
let code = 0;
try {
  await mkdir(phoneDir, { recursive: true, mode: 0o700 });
  // What a killed run or a killed prepare left behind would fail the boot.
  killRecordedEmulator(phoneDir);
  if (emulatorsOf(settings.avd).length) throw new Error(`The virtual device "${settings.avd}" is open in another emulator. Close it first.`);
  clearStaleLocks(dir);
  // Gone first: a prepare that stops half way must leave a phone that is refused.
  await rm(path.join(dir, BASELINE_FILE), { force: true });
  await rm(path.join(dir, "snapshots", BASELINE_SNAPSHOT), { recursive: true, force: true });
  say("Wiping the phone and booting it cold. This takes a minute or two.");
  const self = [...process.execArgv, path.resolve(import.meta.filename), "--inside"];
  const { cmd, args } = settings.isolation === "netns" ? netnsWrap(process.execPath, self) : { cmd: process.execPath, args: self };
  const started = Date.now();
  // The inner part reads the same config, so it gets the same environment.
  const inner = await exec(cmd, args, { env: process.env, timeout: 900_000, maxBuffer: 1024 * 1024 }).catch((err: { stdout?: string; stderr?: string; message: string }) => {
    throw new Error(String(err.stderr || err.message).trim().split("\n").slice(-3).join("\n"));
  });
  const result = JSON.parse(inner.stdout.trim().split("\n").at(-1) ?? "{}") as { marker?: string; packages?: string[]; bootMs?: number };
  if (!result.marker || !Array.isArray(result.packages)) throw new Error("The boot did not report a baseline");
  const baseline: Baseline = {
    marker: result.marker,
    snapshot: BASELINE_SNAPSHOT,
    avd: settings.avd,
    gpu: settings.gpu,
    isolation: settings.isolation,
    createdAt: new Date().toISOString(),
    packages: result.packages,
  };
  await writeFile(path.join(dir, `${BASELINE_FILE}.tmp`), JSON.stringify(baseline, null, 2));
  await rename(path.join(dir, `${BASELINE_FILE}.tmp`), path.join(dir, BASELINE_FILE));
  say(`Baseline saved (cold boot ${((result.bootMs ?? 0) / 1000).toFixed(0)} s, all of it ${((Date.now() - started) / 1000).toFixed(0)} s). Checking that it loads.`);

  // The proof that counts: start the way a run does.
  const session = new PhoneSession({ settings, dir: phoneDir, runId: "PREPARE", log: say });
  const loadStarted = Date.now();
  try {
    await session.start();
    say(`The phone starts from its baseline in ${((Date.now() - loadStarted) / 1000).toFixed(1)} s. It is ready for runs.`);
  } catch (err) {
    await rm(path.join(dir, BASELINE_FILE), { force: true });
    throw err;
  } finally {
    await session.stop();
  }
} catch (err) {
  console.error(`\nThe phone was not prepared: ${(err as Error).message}`);
  code = 1;
} finally {
  await queue.release();
}
process.exit(code);
