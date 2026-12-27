import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkConfig } from "../src/config.mts";
import { bearerOk, inSubnet, phoneInput, shotName } from "../src/lib/bridge-commands.mts";
import { PhoneQueue, readQueueSync, ticketAlive } from "../src/lib/phone-queue.mts";
import {
  BASELINE_SNAPSHOT, emulatorArgs, netnsCommand, parseBaseline, resolvePhoneSettings, serialOf, setupProblems,
} from "../src/lib/phone.mts";

// ---- The line for the phone, with processes and a clock that the test owns.

/** A small world: which pids run (and since when), what time it is, and a sleep that moves the clock. */
function world() {
  const procs = new Map();
  const w = {
    time: 1_000_000,
    procs,
    onSleep: null,
    start(pid, ticks = String(pid * 7)) {
      procs.set(pid, ticks);
      return { pid, ticks };
    },
    kill: (pid) => procs.delete(pid),
    deps(self) {
      return {
        now: () => w.time,
        sleep: async (ms) => {
          w.time += ms;
          await w.onSleep?.();
        },
        startOf: (pid) => procs.get(pid) ?? null,
        self,
        random: () => 0.5,
      };
    },
  };
  return w;
}

const tmp = () => mkdtemp(path.join(tmpdir(), "phone-queue-"));
const tickets = async (dir) => (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();

test("a free phone goes to the first run at once, and a second look by the same run costs nothing", async () => {
  const w = world();
  const dir = await tmp();
  const a = new PhoneQueue(dir, w.deps(w.start(100)));
  const got = await a.acquire({ runId: "ABC-1", waitMs: 0 });
  assert.equal(got.ok, true);
  assert.equal(got.waitedMs, 0);
  assert.equal(await a.holds(), true);
  assert.equal((await a.acquire({ runId: "ABC-1", waitMs: 0 })).ok, true);
  assert.equal((await tickets(dir)).length, 1);
  assert.equal(readQueueSync(dir, w.deps(null).startOf).holder.runId, "ABC-1");
});

test("a second run waits, is told who has the phone, and gets it when the first gives it back", async () => {
  const w = world();
  const dir = await tmp();
  const a = new PhoneQueue(dir, w.deps(w.start(100)));
  const b = new PhoneQueue(dir, w.deps(w.start(200)));
  await a.acquire({ runId: "ABC-1", waitMs: 0 });
  const told = [];
  let sleeps = 0;
  w.onSleep = async () => {
    // Still held after two polls, then the first run ends its walk.
    if (++sleeps === 3) await a.release();
  };
  const got = await b.acquire({ runId: "ABC-2", waitMs: 60_000, pollMs: 2_000, onWait: (holder, ahead) => told.push([holder, ahead]) });
  assert.equal(got.ok, true);
  assert.deepEqual(told, [["ABC-1", 1]]);
  assert.equal(got.waitedMs, 6_000);
  assert.equal(await b.holds(), true);
  assert.equal(await a.holds(), false);
});

test("the wait is bounded: after it the run leaves the line and learns who held the phone", async () => {
  const w = world();
  const dir = await tmp();
  const a = new PhoneQueue(dir, w.deps(w.start(100)));
  const b = new PhoneQueue(dir, w.deps(w.start(200)));
  await a.acquire({ runId: "ABC-1", waitMs: 0 });
  const got = await b.acquire({ runId: "ABC-2", waitMs: 10_000, pollMs: 4_000 });
  assert.deepEqual({ ok: got.ok, reason: got.reason, holder: got.holder }, { ok: false, reason: "timeout", holder: "ABC-1" });
  assert.ok(got.waitedMs >= 10_000 && got.waitedMs < 14_000);
  // Its ticket is gone, the holder's is not.
  assert.equal((await tickets(dir)).length, 1);
  assert.equal(await a.holds(), true);
});

test("a stopped run leaves the line at the next look", async () => {
  const w = world();
  const dir = await tmp();
  const a = new PhoneQueue(dir, w.deps(w.start(100)));
  const b = new PhoneQueue(dir, w.deps(w.start(200)));
  await a.acquire({ runId: "ABC-1", waitMs: 0 });
  let stop = false;
  w.onSleep = () => void (stop = true);
  const got = await b.acquire({ runId: "ABC-2", waitMs: 3_600_000, shouldStop: () => stop });
  assert.equal(got.ok, false);
  assert.equal(got.reason, "stopped");
  assert.equal((await tickets(dir)).length, 1);
});

test("the line is first come, first served", async () => {
  const w = world();
  const dir = await tmp();
  const queues = [100, 200, 300, 400].map((pid) => new PhoneQueue(dir, w.deps(w.start(pid))));
  await queues[0].acquire({ runId: "ABC-0", waitMs: 0 });
  const order = [];
  // Each waiter gives the phone back as soon as it gets it.
  const waiting = [1, 2, 3].map(async (i) => {
    // Joined in this order, one tick apart.
    await new Promise((r) => setTimeout(r, i * 20));
    const got = await queues[i].acquire({ runId: `ABC-${i}`, waitMs: 600_000, pollMs: 1 });
    assert.equal(got.ok, true);
    order.push(i);
    await queues[i].release();
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(readQueueSync(dir, w.deps(null).startOf).waiting.map((t) => t.runId), ["ABC-1", "ABC-2", "ABC-3"]);
  await queues[0].release();
  await Promise.all(waiting);
  assert.deepEqual(order, [1, 2, 3]);
});

test("a holder that was killed never blocks the line: its ticket is skipped and removed", async () => {
  const w = world();
  const dir = await tmp();
  const dead = new PhoneQueue(dir, w.deps(w.start(100)));
  await dead.acquire({ runId: "ABC-1", waitMs: 0 });
  w.kill(100);
  const b = new PhoneQueue(dir, w.deps(w.start(200)));
  const got = await b.acquire({ runId: "ABC-2", waitMs: 0 });
  assert.equal(got.ok, true);
  assert.equal((await tickets(dir)).length, 1);
});

test("a pid that the system handed out again is not the old holder", async () => {
  const w = world();
  const dir = await tmp();
  const old = new PhoneQueue(dir, w.deps(w.start(100, "5000")));
  await old.acquire({ runId: "ABC-1", waitMs: 0 });
  // The run died, and some other program now has pid 100, started later.
  w.start(100, "9000");
  assert.equal(ticketAlive({ seq: 1, runId: "ABC-1", pid: 100, ticks: "5000", at: "" }, w.deps(null).startOf), false);
  const b = new PhoneQueue(dir, w.deps(w.start(200)));
  assert.equal((await b.acquire({ runId: "ABC-2", waitMs: 0 })).ok, true);
});

test("a process whose start time can not be read counts as alive: the phone is never given twice on a guess", () => {
  assert.equal(ticketAlive({ seq: 1, runId: "A-1", pid: 5, ticks: "77", at: "" }, () => "unknown"), true);
  assert.equal(ticketAlive({ seq: 1, runId: "A-1", pid: 5, ticks: "77", at: "" }, () => null), false);
});

test("many runs asking in the same moment end with exactly one holder, and every one gets its turn", async () => {
  const w = world();
  const dir = await tmp();
  const queues = Array.from({ length: 12 }, (_, i) => new PhoneQueue(dir, w.deps(w.start(1000 + i))));
  let inside = 0;
  let most = 0;
  let turns = 0;
  await Promise.all(
    queues.map(async (q, i) => {
      const got = await q.acquire({ runId: `ABC-${i}`, waitMs: 3_600_000, pollMs: 1 });
      assert.equal(got.ok, true);
      inside += 1;
      most = Math.max(most, inside);
      turns += 1;
      // Hold over a few turns of the event loop, so an overlap would show.
      for (let k = 0; k < 5; k++) await new Promise((r) => setImmediate(r));
      assert.equal(await q.holds(), true);
      inside -= 1;
      await q.release();
    }),
  );
  assert.equal(most, 1);
  assert.equal(turns, 12);
  assert.deepEqual(await tickets(dir), []);
});

test("a ticket made from an old look at the folder steps back instead of jumping the holder", async () => {
  const w = world();
  const dir = await tmp();
  const holder = w.start(200);
  const deps = w.deps(w.start(300));
  let planted = false;
  // The late run has listed an empty folder and is about to make its ticket.
  // In that gap another run takes a higher ticket and counts as the holder.
  deps.random = () => {
    if (!planted) {
      planted = true;
      writeFileSync(path.join(dir, "0000000002000000.json"), JSON.stringify({ runId: "ABC-2", pid: holder.pid, ticks: holder.ticks, at: "2026-01-01T00:00:00.000Z" }));
    }
    return 0.5;
  };
  await mkdir(dir, { recursive: true });
  const late = new PhoneQueue(dir, deps);
  const got = await late.acquire({ runId: "ABC-3", waitMs: 0 });
  // Its ticket was below the holder's. It must not win with it.
  assert.equal(got.ok, false);
  assert.equal(got.holder, "ABC-2");
  assert.deepEqual(await tickets(dir), ["0000000002000000.json"]);
});

test("files in the folder that are no ticket of ours never hold the phone", async () => {
  const w = world();
  const dir = await tmp();
  await writeFile(path.join(dir, "0000000000000001.json"), "{ not json");
  await writeFile(path.join(dir, "0000000000000002.json"), JSON.stringify({ runId: "../../etc", pid: 1, ticks: "1", at: "" }));
  await writeFile(path.join(dir, "notes.txt"), "hello");
  const a = new PhoneQueue(dir, w.deps(w.start(100)));
  assert.equal((await a.acquire({ runId: "ABC-1", waitMs: 0 })).ok, true);
  assert.deepEqual(await readdir(dir).then((f) => f.sort()), ["0000000001000000.json", "notes.txt"]);
  await assert.rejects(new PhoneQueue(dir, w.deps(w.start(101))).acquire({ runId: "bad id", waitMs: 0 }), /Not a run id/);
});

test("a ticket is written whole: the folder never shows a half written one", async () => {
  const w = world();
  const dir = await tmp();
  const a = new PhoneQueue(dir, w.deps(w.start(100)));
  await a.acquire({ runId: "ABC-1", waitMs: 0 });
  const [file] = await tickets(dir);
  const t = JSON.parse(await readFile(path.join(dir, file), "utf8"));
  assert.deepEqual({ runId: t.runId, pid: t.pid, ticks: t.ticks }, { runId: "ABC-1", pid: 100, ticks: "700" });
  assert.equal((await readdir(dir)).some((f) => f.startsWith("tmp-")), false);
  a.releaseSync();
  assert.deepEqual(await tickets(dir), []);
});

// ---- What the bridge takes from a sandbox.

test("taps and swipes take numbers on the screen and nothing else", () => {
  assert.deepEqual(phoneInput("POST /tap", { x: 540, y: 1200.4 }).shell, ["input", "tap", "540", "1200"]);
  assert.deepEqual(phoneInput("POST /swipe", { x1: 1, y1: 2, x2: 3, y2: 4 }).shell, ["input", "swipe", "1", "2", "3", "4", "300"]);
  const hostile = [
    { x: "540; reboot", y: 1 }, { x: "540", y: "1" }, { x: -1, y: 1 }, { x: 1081, y: 1 }, { x: 1, y: 2401 }, { x: Number.NaN, y: 1 },
    { x: Infinity, y: 1 }, { x: [1], y: 1 }, { x: { valueOf: () => 1 }, y: 1 }, { x: null, y: 1 }, {}, { x: "$(id)", y: "`id`" }, { x: true, y: 1 },
  ];
  for (const body of hostile) assert.equal(phoneInput("POST /tap", body).ok, false, JSON.stringify(body));
  assert.equal(phoneInput("POST /swipe", { x1: 1, y1: 2, x2: 3, y2: 4, ms: "1 && id" }).ok, false);
  assert.equal(phoneInput("POST /swipe", { x1: 1, y1: 2, x2: 3, y2: 4, ms: 999999 }).ok, false);
});

test("typed text can not carry anything the phone's shell would act on", () => {
  const typed = (text) => phoneInput("POST /text", { text });
  assert.deepEqual(typed("owner@walk.test").shell, ["input", "text", "owner@walk.test"]);
  assert.deepEqual(typed("two words").shell, ["input", "text", "two%swords"]);
  for (const text of ["a; reboot", "$(reboot)", "`id`", "a | sh", "a && b", "a > /sdcard/x", "a\nreboot", "a\\b", "'x'", '"x"', "a%sb", "a*b", "~root", "a#b", "{a,b}", "x\0y"]) {
    const out = typed(text);
    assert.equal(out.ok, true, text);
    assert.match(out.shell[2], /^[A-Za-z0-9_@.\-+:,/%]+$/, text);
    // The only percent sign left is the one that stands for a space.
    assert.equal(/%(?!s)/.test(out.shell[2]), false, text);
  }
  // Only specials, an option for `input`, not text at all, or too long.
  for (const text of [";|&", "-h", "--help me", "", 5, null, ["a"], { toString: () => "x" }, "a".repeat(501)]) assert.equal(typed(text).ok, false, String(text));
});

test("keys come from a fixed list, and names that live on every object are not keys", () => {
  assert.deepEqual(phoneInput("POST /key", { key: "back" }).shell, ["input", "keyevent", "KEYCODE_BACK"]);
  for (const key of ["constructor", "__proto__", "toString", "KEYCODE_POWER", "power", "back; id", 4, null, ["back"]]) {
    assert.equal(phoneInput("POST /key", { key }).ok, false, String(key));
  }
});

test("there is no route for a shell, a file, a forward or an install", () => {
  for (const route of ["POST /shell", "POST /adb", "POST /push", "POST /pull", "GET /file", "POST /forward", "POST /reverse", "POST /install", "POST /app/install", "POST /exec", "GET /tap", "DELETE /tap"]) {
    assert.equal(phoneInput(route, { cmd: "id", x: 1, y: 1 }), null, route);
  }
});

test("a screenshot name can not leave the report folder", () => {
  assert.equal(shotName("Issue Notes/After"), "issue-notes-after");
  assert.equal(shotName("../../../etc/passwd"), "---------etc-passwd");
  assert.equal(shotName("a".repeat(100)).length, 40);
  for (const bad of ["", "...", "///", null, 5, ["a"]]) assert.equal(shotName(bad), null, String(bad));
});

test("the bridge wants this run's secret, whole", () => {
  const token = "a".repeat(36);
  assert.equal(bearerOk(`Bearer ${token}`, token), true);
  for (const header of [undefined, "", token, `Bearer ${token}x`, `Bearer ${token.slice(1)}`, `bearer ${token}`, `Bearer ${"b".repeat(36)}`, [`Bearer ${token}`], `Bearer ${token}\n`]) {
    assert.equal(bearerOk(header, token), false, String(header));
  }
});

test("the bridge answers only callers on the run's own network", () => {
  assert.equal(inSubnet("172.20.0.3", "172.20.0.0/16"), true);
  assert.equal(inSubnet("::ffff:172.20.0.3", "172.20.0.0/16"), true);
  assert.equal(inSubnet("10.9.8.7", "10.9.8.0/24"), true);
  for (const [ip, net] of [
    ["172.21.0.3", "172.20.0.0/16"], ["127.0.0.1", "172.20.0.0/16"], ["192.168.1.20", "172.20.0.0/16"], ["10.9.9.7", "10.9.8.0/24"],
    ["::1", "172.20.0.0/16"], [undefined, "172.20.0.0/16"], ["172.20.0.3", "0.0.0.0/0"], ["172.20.0.3", "garbage"], ["999.1.1.1", "172.20.0.0/16"], ["172.20.0.3", "172.20.0.0/40"],
  ]) {
    assert.equal(inSubnet(ip, net), false, `${ip} in ${net}`);
  }
});

// ---- The phone's settings and what the emulator is started with.

const expand = (p) => p.replace(/^~\//, "/home/someone/");
const settings = (extra = {}) => resolvePhoneSettings({ package: "com.example.app", ...extra }, expand, {});

test("the phone is isolated unless the config says the loud word", () => {
  assert.equal(settings().isolation, "netns");
  assert.equal(settings({ unsafeShareHostNetwork: false }).isolation, "netns");
  assert.equal(settings({ unsafeShareHostNetwork: true }).isolation, "host");
  assert.throws(() => settings({ unsafeShareHostNetwork: "yes" }), /unsafeShareHostNetwork/);
  // In the namespace the adb server finds the phone by address, not by name.
  assert.equal(serialOf(settings()), "127.0.0.1:5561");
  assert.equal(serialOf(settings({ unsafeShareHostNetwork: true, port: 5570 })), "emulator-5570");
});

test("phone settings that would reach adb, the emulator or a path as something else are refused", () => {
  assert.equal(settings().waitMs, 30 * 60_000);
  assert.equal(settings({ waitMinutes: 0 }).waitMs, 0);
  assert.equal(settings().sdk, "/home/someone/Android/Sdk");
  for (const bad of [
    { package: "" }, { package: "app" }, { package: "com.example.app; id" }, { package: "-r" }, { package: "com..app" },
    { avd: "-wipe-data" }, { avd: "a b" }, { avd: "../x" }, { avd: "" },
    { port: 5561 }, { port: 80 }, { port: 5586 }, { port: "5560" }, { apiPort: 0 }, { apiPort: 70000 },
    { gpu: "host -wipe-data" }, { waitMinutes: -1 }, { waitMinutes: 1.5 }, { waitMinutes: 100000 }, { bootSeconds: 1 }, { sdk: "a\nb" },
  ]) {
    assert.throws(() => settings(bad), /config "phone\./, JSON.stringify(bad));
  }
});

test("config.json is refused at once for a phone block that can not work", () => {
  const good = { name: "X", repo: "/tmp/x", baseBranch: "main", issuePrefix: "ABC", github: "me/x" };
  assert.equal(checkConfig(good).phone, null);
  assert.equal(checkConfig({ ...good, phone: null }).phone, null);
  assert.equal(checkConfig({ ...good, phone: { package: "com.example.app" } }).phone.package, "com.example.app");
  assert.throws(() => checkConfig({ ...good, phone: {} }), /phone\.package/);
  assert.throws(() => checkConfig({ ...good, phone: { package: "com.example.app", unsafeShareHostNetwork: 1 } }), /unsafeShareHostNetwork/);
  assert.throws(() => checkConfig({ ...good, phone: { package: "com.example.app", waitMinutes: "long" } }), /waitMinutes/);
});

test("a run's emulator loads the baseline or nothing, never saves, and gets nothing of this computer", () => {
  const args = emulatorArgs(settings(), "run");
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after("-snapshot"), BASELINE_SNAPSHOT);
  for (const flag of ["-force-snapshot-load", "-no-snapshot-save", "-no-window", "-no-audio"]) assert.ok(args.includes(flag), flag);
  assert.equal(args.includes("-wipe-data"), false);
  assert.equal(after("-feature"), "-ClipboardSharing");
  assert.equal(after("-camera-back"), "none");
  assert.equal(after("-camera-front"), "none");
  // Only the one boot that makes the baseline wipes.
  assert.ok(emulatorArgs(settings(), "prepare").includes("-wipe-data"));
  assert.equal(emulatorArgs(settings(), "prepare").includes("-snapshot"), false);
});

test("the namespace command cuts the network, dies with the run, and passes names as arguments, not as script text", () => {
  const { cmd, args } = netnsCommand(settings({ avd: "my_phone" }), "/data/phone", emulatorArgs(settings({ avd: "my_phone" }), "run"));
  assert.equal(cmd, "bwrap");
  for (const flag of ["--unshare-net", "--unshare-pid", "--die-with-parent"]) assert.ok(args.includes(flag), flag);
  const script = args[args.indexOf("-c") + 1];
  assert.equal(script.includes("my_phone"), false);
  assert.equal(script.includes("/data/phone"), false);
  assert.equal(args[args.indexOf("ADB_SERVER_SOCKET") + 1], "localfilesystem:/data/phone/adb.sock");
  assert.ok(args.includes("/home/someone/Android/Sdk/emulator/emulator"));
});

test("a phone without a clean baseline, or without its namespace, is refused with what to do", () => {
  const s = settings();
  const baseline = { marker: "ab".repeat(16), snapshot: BASELINE_SNAPSHOT, avd: s.avd, gpu: s.gpu, isolation: "netns", createdAt: "2026-01-01T00:00:00.000Z", packages: [] };
  const check = (o) => setupProblems(s, { baselineText: JSON.stringify(baseline), isolation: null, has: () => true, ...o });
  assert.deepEqual(check({}), []);
  assert.match(check({ baselineText: null })[0], /no clean baseline.*phone:prepare/);
  assert.match(check({ baselineText: "{}" })[0], /no clean baseline/);
  assert.match(check({ baselineText: JSON.stringify({ ...baseline, marker: "x; id" }) })[0], /no clean baseline/);
  assert.match(check({ baselineText: JSON.stringify({ ...baseline, avd: "other" }) })[0], /other settings/);
  // Prepared in the unsafe mode: not good enough for the isolated one.
  assert.match(check({ baselineText: JSON.stringify({ ...baseline, isolation: "host" }) })[0], /other settings/);
  assert.match(check({ isolation: "bubblewrap (the program bwrap) is not installed" })[0], /stays off/);
  assert.match(check({ has: () => false })[0], /phone\.sdk/);
  // The unsafe mode does not ask for the namespace.
  const unsafe = settings({ unsafeShareHostNetwork: true });
  assert.deepEqual(setupProblems(unsafe, { baselineText: JSON.stringify({ ...baseline, isolation: "host" }), isolation: "no bwrap", has: () => true }), []);
  assert.equal(parseBaseline("not json"), null);
});

test("a number is never given out twice, so a late removal of a dead ticket can not hit a live one", async () => {
  const w = world();
  const dir = await tmp();
  const first = new PhoneQueue(dir, w.deps(w.start(100)));
  assert.equal((await first.acquire({ runId: "ABC-1", waitMs: 0 })).ok, true);
  const [old] = await tickets(dir);
  w.kill(100);
  w.time += 1;
  // The folder is empty again after the dead ticket is pruned.
  const second = new PhoneQueue(dir, w.deps(w.start(101)));
  assert.equal((await second.acquire({ runId: "ABC-2", waitMs: 0 })).ok, true);
  const [now] = await tickets(dir);
  assert.notEqual(now, old);
  assert.ok(now > old);
});
