import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  archiveCommand,
  buildApk,
  cacheVolume,
  containerArgs,
  containerName,
  copyOutCommand,
  isNonRootUser,
  isSafeRelPath,
  objectsDirCommand,
  putFileCommand,
  refFor,
  removeBuildContainers,
  resolveBuildSettings,
  resolveShaCommand,
  saveSingleFileFromTar,
  stepCommand,
  ToolError,
  verifyApk,
} from "../src/lib/app-build.mts";
import { hostEnv } from "../src/lib/host-env.mts";
import { INSTANCE_TAG } from "../src/lib/labels.mts";
import { writeIntoAgentDir } from "../src/lib/safe-write.mts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const apkBytes = (extra = 2000) => Buffer.concat([ZIP, Buffer.alloc(extra, 7)]);
const settings = (raw = {}) => resolveBuildSettings(raw, { apiPort: 4000, expand: (p) => p });
const scratch = () => mkdtemp(path.join(tmpdir(), "crewlead-build-test-"));

// One tar entry the way `docker cp <container>:<file> -` sends it.
function tarEntry(name, type, data = Buffer.alloc(0)) {
  const header = Buffer.alloc(512);
  header.write(name, 0, "latin1");
  header.write("0000644\0", 100, "latin1");
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  header.write(type, 156, "latin1");
  header.write("ustar\0", 257, "latin1");
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}
const END = Buffer.alloc(1024);

async function* inPieces(buffer, size = 700) {
  for (let i = 0; i < buffer.length; i += size) yield buffer.subarray(i, i + size);
}

// ---- The environment of host programs.

test("a host program gets only the variables on its list", () => {
  const source = { PATH: "/bin", HOME: "/home/me", LINEAR_API_KEY: "secret", DISPLAY: ":0", DOCKER_HOST: "unix:///x", ANDROID_AVD_HOME: "/avd" };
  assert.deepEqual(hostEnv("git", {}, source), { PATH: "/bin", HOME: "/home/me" });
  assert.deepEqual(hostEnv("docker", {}, source), { PATH: "/bin", HOME: "/home/me", DOCKER_HOST: "unix:///x" });
  assert.deepEqual(hostEnv("chrome", {}, source), { PATH: "/bin", HOME: "/home/me", DISPLAY: ":0" });
  assert.deepEqual(hostEnv("adb", { ANDROID_HOME: "/sdk" }, source), { PATH: "/bin", HOME: "/home/me", ANDROID_AVD_HOME: "/avd", ANDROID_HOME: "/sdk" });
  assert.equal(hostEnv("emulator", {}, source).DISPLAY, ":0");
  for (const program of ["git", "docker", "adb", "emulator", "chrome"]) assert.ok(!("LINEAR_API_KEY" in hostEnv(program, {}, source)));
});

// ---- Names and paths.

test("paths into the source tree stay inside it", () => {
  for (const ok of [".env.dev", "assets/config/app.env", "apps/mobile", "a+b@c/d-e_f.txt"]) assert.ok(isSafeRelPath(ok), ok);
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "-rf", "a b", "a\nb", "a;b", "$(x)", "a/", 7, null]) {
    assert.ok(!isSafeRelPath(bad), String(bad));
  }
});

test("a branch becomes a full ref, and option like names are refused", () => {
  assert.equal(refFor("agent/abc-1"), "refs/heads/agent/abc-1");
  assert.equal(refFor("refs/heads/agent/abc-1"), "refs/heads/agent/abc-1");
  for (const bad of ["--upload-pack=x", "a..b", "a b", "", "x.lock", "a/"]) assert.throws(() => refFor(bad), /branch name/);
});

test("only an image with a user that is not root is used", () => {
  for (const ok of ["builder", "1000", "1000:1000", "builder:builder"]) assert.ok(isNonRootUser(ok), ok);
  for (const bad of ["", "root", "0", "0:0", "root:root", "00", undefined, null]) assert.ok(!isNonRootUser(bad), String(bad));
});

test("build settings get safe defaults", () => {
  const s = settings();
  assert.equal(s.image, "crewlead-app-build:local");
  assert.equal(s.cache, "issue");
  assert.equal(s.network, "bridge");
  assert.equal(s.deadlineMs, 15 * 60_000);
  assert.deepEqual(s.files, []);
  assert.deepEqual(s.commands[0], ["flutter", "pub", "get"]);
  assert.ok(s.commands[1].includes("--dart-define=API_BASE_URL=http://localhost:4000"));
});

test("build settings that would bend a docker or shell argument are refused", () => {
  const cases = [
    { buildImage: "--privileged" },
    { buildNetwork: "host" },
    { buildNetwork: "a b" },
    { buildCache: "host" },
    { buildMemory: "lots" },
    { buildCpus: 0 },
    { buildMinutes: 0 },
    { buildMinutes: 1.5 },
    { appDir: "../other" },
    { apkPath: "/etc/passwd" },
    { buildCommands: [] },
    { buildCommands: ["flutter build"] },
    { buildCommands: [["--help"]] },
    { buildCommands: [["flutter", 7]] },
    { buildFiles: [{ host: "relative.env", path: ".env" }] },
    { buildFiles: [{ host: "/home/me/.env", path: "../.env" }] },
    { buildFiles: "x" },
  ];
  for (const raw of cases) assert.throws(() => settings(raw), /config "phone\./, JSON.stringify(raw));
});

test("build files take a home path and a place in the repo", () => {
  const s = resolveBuildSettings({ buildFiles: [{ host: "~/keys/.env.dev", path: ".env.dev" }] }, { apiPort: 4000, expand: (p) => p.replace("~", "/home/me") });
  assert.deepEqual(s.files, [{ host: "/home/me/keys/.env.dev", path: ".env.dev" }]);
});

// ---- What docker and git are asked to do.

test("the build container is locked down and mounts nothing of the host", () => {
  const args = containerArgs({ name: containerName("ABC-12", "ab12cd34"), issueId: "ABC-12", settings: settings() });
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.equal(flag("--name"), `crewlead-build-${INSTANCE_TAG}-abc-12-ab12cd34`);
  assert.equal(flag("--cap-drop"), "ALL");
  assert.equal(flag("--security-opt"), "no-new-privileges");
  assert.equal(flag("--memory"), "8g");
  assert.equal(flag("--memory-swap"), "8g");
  assert.equal(flag("--cpus"), "4");
  assert.equal(flag("--pids-limit"), "4096");
  assert.equal(flag("--network"), "bridge");
  assert.ok(args.includes("crewlead.run=ABC-12"));
  assert.ok(args.includes("--rm"));
  // Longer than the deadline, so the container ends by itself if the host forgets it.
  assert.equal(args.at(-1), String(15 * 60 + 120));
  assert.equal(args.at(-2), "crewlead-app-build:local");

  const mounts = args.filter((a, i) => args[i - 1] === "--mount");
  assert.deepEqual(mounts, ["type=volume,dst=/work", `type=volume,src=crewlead-build-cache-${INSTANCE_TAG}-abc-12,dst=/cache`]);
  const joined = args.join(" ");
  for (const never of ["--privileged", "docker.sock", "type=bind", "--volume", " -v ", "--pid ", "--cap-add", "--user root", "--device"]) {
    assert.ok(!joined.includes(never), never);
  }
});

test("the package cache is per issue unless the config shares it or turns it off", () => {
  // The instance is part of each name: two crewleads on one Docker never share or remove each other's.
  assert.match(INSTANCE_TAG, /^[0-9a-f]{8}$/);
  assert.equal(cacheVolume("ABC-1", "issue"), `crewlead-build-cache-${INSTANCE_TAG}-abc-1`);
  assert.equal(cacheVolume("ABC-1", "shared"), `crewlead-build-cache-${INSTANCE_TAG}-shared`);
  assert.equal(cacheVolume("ABC-1", "none"), null);
  const none = containerArgs({ name: "crewlead-build-abc-1-x", issueId: "ABC-1", settings: settings({ buildCache: "none" }) });
  assert.ok(!none.join(" ").includes("dst=/cache"));
});

test("a run's own network wins over the configured one, and bad names stop the build", () => {
  const args = containerArgs({ name: "crewlead-build-abc-1-x", issueId: "ABC-1", settings: settings(), network: "crewlead-egress" });
  assert.equal(args[args.indexOf("--network") + 1], "crewlead-egress");
  assert.throws(() => containerArgs({ name: "crewlead-build-abc-1-x", issueId: "ABC-1", settings: settings(), network: "host" }));
  assert.throws(() => containerArgs({ name: "crewlead-build-abc-1-x", issueId: "ABC 1; rm", settings: settings() }));
});

test("git on the agent's repo runs with config programs switched off", () => {
  for (const c of [resolveShaCommand("/data/clones/ABC-1", "refs/heads/agent/abc-1"), objectsDirCommand("/data/clones/ABC-1")]) {
    const line = c.args.join(" ");
    for (const want of ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.attributesFile=/dev/null", "--no-pager", "-C /data/clones/ABC-1"]) {
      assert.ok(line.includes(want), want);
    }
    assert.equal(c.env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(c.env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(c.env.GIT_CEILING_DIRECTORIES, "/data/clones");
    assert.ok(!("LINEAR_API_KEY" in c.env));
  }
  assert.ok(resolveShaCommand("/r", "refs/heads/x").args.includes("refs/heads/x^{commit}"));
});

test("the source is archived from the host's scratch repo, by commit id only", () => {
  const c = archiveCommand("/data/build/ABC-1/src.git", "/data/clones/ABC-1/.git/objects", SHA);
  assert.ok(c.args.includes("--git-dir=/data/build/ABC-1/src.git"));
  assert.deepEqual(c.args.slice(-3), ["archive", "--format=tar", SHA]);
  // Never run inside the agent's repo: its config could name a filter program.
  assert.ok(!c.args.includes("-C"));
  assert.equal(c.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, "/data/clones/ABC-1/.git/objects");
  for (const bad of ["HEAD", "agent/abc-1", `${SHA} --output=/x`, SHA.slice(1), `--exec=x`]) {
    assert.throws(() => archiveCommand("/s", "/o", bad), /commit id/);
  }
});

test("build steps and files go in as arguments, never as shell text", () => {
  const s = settings({ appDir: "apps/mobile" });
  const step = stepCommand("box", s, ["flutter", "build", "apk", "--dart-define=A=$(id)"]);
  assert.deepEqual(step.args, ["exec", "--workdir", "/work/apps/mobile", "box", "flutter", "build", "apk", "--dart-define=A=$(id)"]);
  const put = putFileCommand("box", ".env.dev");
  assert.deepEqual(put.args.slice(-2), ["put", ".env.dev"]);
  assert.ok(!put.args[put.args.indexOf("-c") + 1].includes(".env.dev"));
  assert.deepEqual(copyOutCommand("box", s).args, ["cp", "box:/work/apps/mobile/build/app/outputs/flutter-apk/app-debug.apk", "-"]);
});

// ---- The APK on its way out.

test("a regular APK comes out of the tar stream byte for byte", async () => {
  const dir = await scratch();
  const apk = apkBytes(5000);
  const stream = Buffer.concat([tarEntry("pax", "x", Buffer.from("30 mtime=1700000000.000000000\n")), tarEntry("app-debug.apk", "0", apk), END]);
  const dest = path.join(dir, "app.apk");
  assert.equal(await saveSingleFileFromTar(inPieces(stream), dest, 1024 * 1024), apk.length);
  assert.deepEqual(await readFile(dest), apk);
  await verifyApk(dest, 1024 * 1024);
});

test("anything but one regular zip file is refused and leaves nothing behind", async () => {
  const dir = await scratch();
  const cases = [
    ["a link", tarEntry("app-debug.apk", "2"), /link/],
    ["a folder", Buffer.concat([tarEntry("app-debug.apk/", "5"), tarEntry("app-debug.apk/x", "0", apkBytes())]), /folder/],
    ["a device", tarEntry("app-debug.apk", "3"), /not a regular file/],
    ["too large", tarEntry("app-debug.apk", "0", apkBytes(3 * 1024 * 1024)), /larger than/],
    ["not a zip", tarEntry("app-debug.apk", "0", Buffer.alloc(4000, 1)), /not an APK/],
    ["empty", tarEntry("app-debug.apk", "0"), /empty/],
    ["nothing", END, /no file/],
    ["no stream", Buffer.alloc(0), /no file came out/],
    ["cut short", tarEntry("app-debug.apk", "0", apkBytes(4000)).subarray(0, 2000), /cut short/],
  ];
  for (const [label, stream, message] of cases) {
    const dest = path.join(dir, `${label.replace(/\W/g, "-")}.apk`);
    await assert.rejects(saveSingleFileFromTar(inPieces(stream), dest, 1024 * 1024), message, label);
    assert.equal(await lstat(dest).catch(() => null), null, label);
  }
});

test("the APK is never written through something already at its place", async () => {
  const dir = await scratch();
  const victim = path.join(dir, "victim");
  await writeFile(victim, "keep");
  const dest = path.join(dir, "app.apk");
  await symlink(victim, dest);
  await assert.rejects(saveSingleFileFromTar(inPieces(Buffer.concat([tarEntry("a.apk", "0", apkBytes()), END])), dest, 1024 * 1024));
  assert.equal(await readFile(victim, "utf8"), "keep");
});

test("the last check before install refuses links, odd sizes and files that are not zips", async () => {
  const dir = await scratch();
  const good = path.join(dir, "good.apk");
  await writeFile(good, apkBytes());
  await verifyApk(good, 1024 * 1024);
  await assert.rejects(verifyApk(good, 100), /size/);
  const link = path.join(dir, "link.apk");
  await symlink(good, link);
  await assert.rejects(verifyApk(link, 1024 * 1024), /regular file/);
  const text = path.join(dir, "text.apk");
  await writeFile(text, "not a zip at all");
  await assert.rejects(verifyApk(text, 1024 * 1024), /not an APK/);
  await assert.rejects(verifyApk(path.join(dir, "missing.apk"), 1024 * 1024), /did not arrive/);
});

// ---- Screenshots into the agent's folder.

test("a screenshot replaces a planted link instead of writing through it", async () => {
  const root = await scratch();
  const victim = path.join(root, "authorized_keys");
  await writeFile(victim, "keep");
  const dir = path.join(root, "worktree", ".agent-report");
  await mkdir(path.join(root, "worktree"));
  await writeIntoAgentDir(dir, "shot-first.png", Buffer.from("one"));
  await symlink(victim, path.join(dir, "shot-evil.png"));
  await writeIntoAgentDir(dir, "shot-evil.png", Buffer.from("two"));
  assert.equal(await readFile(victim, "utf8"), "keep");
  assert.ok((await lstat(path.join(dir, "shot-evil.png"))).isFile());
  assert.equal(await readFile(path.join(dir, "shot-evil.png"), "utf8"), "two");
  // Taking the same shot twice keeps the newer one.
  await writeIntoAgentDir(dir, "shot-first.png", Buffer.from("three"));
  assert.equal(await readFile(path.join(dir, "shot-first.png"), "utf8"), "three");
});

test("a report folder that is a link, and file names with a path in them, are refused", async () => {
  const root = await scratch();
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(path.join(root, "worktree"));
  const dir = path.join(root, "worktree", ".agent-report");
  await symlink(elsewhere, dir);
  await assert.rejects(writeIntoAgentDir(dir, "shot-a.png", Buffer.from("x")), /bad_report_dir/);
  assert.equal(await lstat(path.join(elsewhere, "shot-a.png")).catch(() => null), null);

  const dangling = path.join(root, "worktree", ".dangling-report");
  await symlink(path.join(root, "not-there"), dangling);
  await assert.rejects(writeIntoAgentDir(dangling, "shot-a.png", Buffer.from("x")), /bad_report_dir/);
  assert.equal(await lstat(path.join(root, "not-there")).catch(() => null), null);

  const real = path.join(root, "worktree", ".real-report");
  for (const name of ["../shot.png", "a/b.png", "", ".", "..", ".hidden"]) {
    await assert.rejects(writeIntoAgentDir(real, name, Buffer.from("x")), /bad_file_name/, name);
  }
});

// ---- The whole build, with docker and git played by a script.

function fakeTools(over = {}) {
  const calls = [];
  const line = (c) => `${c.cmd} ${c.args.join(" ")}`;
  const answer = async (c) => {
    const text = line(c);
    calls.push(text);
    for (const [match, reply] of Object.entries(over)) {
      // "pipe" and "tar" are not commands: they script the other two calls.
      if (match !== "pipe" && match !== "tar" && text.includes(match)) return typeof reply === "function" ? reply(c) : reply;
    }
    if (text.includes("image inspect")) return { stdout: '"builder"\n', stderr: "" };
    if (text.includes("--git-path")) return { stdout: "/data/clones/ABC-1/.git/objects\n", stderr: "" };
    if (text.includes("rev-parse")) return { stdout: `${SHA}\n`, stderr: "" };
    return { stdout: "", stderr: "" };
  };
  return {
    calls,
    inputs: [],
    async run(c, o) {
      if (o.input) this.inputs.push(o.input.toString());
      return answer(c);
    },
    async pipe(from, to) {
      calls.push(`${line(from)} | ${line(to)}`);
      if (over.pipe) throw over.pipe;
    },
    async read(c, _o, sink) {
      calls.push(line(c));
      return sink(inPieces(over.tar ?? Buffer.concat([tarEntry("app-debug.apk", "0", apkBytes()), END])));
    },
  };
}

async function request(tools, raw = {}, extra = {}) {
  const dir = await scratch();
  return { issueId: "ABC-1", repo: "/data/clones/ABC-1", branch: "agent/abc-1", settings: settings(raw), outDir: path.join(dir, "out"), log: () => {}, tools, ...extra };
}

test("a build goes source in, commands, APK out, container gone", async () => {
  const dir = await scratch();
  const envFile = path.join(dir, "dev.env");
  await writeFile(envFile, "API=1\n");
  const tools = fakeTools();
  const r = await request(tools, { buildFiles: [{ host: envFile, path: ".env.dev" }] });
  const result = await buildApk(r);
  assert.equal(result.ok, true);
  assert.equal(result.sha, SHA);
  assert.equal(result.apk, path.join(r.outDir, "app.apk"));
  assert.deepEqual(await readFile(result.apk), apkBytes());

  const order = ["image inspect", "rev-parse --verify", "--git-path objects", "docker ps --all", "volume create", "docker run --detach", "archive --format=tar", "put .env.dev", "flutter pub get", "flutter build apk", `docker cp crewlead-build-${INSTANCE_TAG}-abc-1-`, `docker rm --force --volumes crewlead-build-${INSTANCE_TAG}-abc-1-`];
  let at = -1;
  for (const want of order) {
    const found = tools.calls.findIndex((c, i) => i > at && c.includes(want));
    assert.ok(found > at, `${want} missing or out of order`);
    at = found;
  }
  assert.deepEqual(tools.inputs, ["API=1\n"]);
  const archive = tools.calls.find((c) => c.includes("archive --format=tar"));
  assert.ok(archive.includes(`--git-dir=${path.join(r.outDir, "src.git")}`) && archive.includes(`| docker exec --interactive crewlead-build-${INSTANCE_TAG}-abc-1-`));
  // The scratch repo is not kept next to the APK.
  assert.equal(await lstat(path.join(r.outDir, "src.git")).catch(() => null), null);
});

test("a failing build command comes back as build_failed with its output, and the container is removed", async () => {
  const tools = fakeTools({
    "flutter build apk": () => {
      throw new ToolError("docker exec ended with code 1", "exit", "lib/main.dart:3:1: Error: Expected ';'\nBUILD FAILED");
    },
  });
  const result = await buildApk(await request(tools));
  assert.equal(result.ok, false);
  assert.equal(result.error, "build_failed");
  assert.match(result.message, /flutter build apk/);
  assert.match(result.message, /Expected ';'/);
  assert.ok(tools.calls.some((c) => c.includes(`docker rm --force --volumes crewlead-build-${INSTANCE_TAG}-abc-1-`)));
  assert.ok(!tools.calls.some((c) => c.startsWith("docker cp")));
});

test("a missing image, or one that runs as root, stops before any container starts", async () => {
  const missing = fakeTools({
    "image inspect": () => {
      throw new ToolError("docker image ended with code 1", "exit", "No such image");
    },
  });
  const a = await buildApk(await request(missing));
  assert.equal(a.error, "build_unavailable");
  assert.match(a.message, /not on this PC yet/);
  const root = fakeTools({ "image inspect": { stdout: '""\n', stderr: "" } });
  const b = await buildApk(await request(root));
  assert.equal(b.error, "build_unavailable");
  assert.match(b.message, /as root/);
  for (const tools of [missing, root]) assert.ok(!tools.calls.some((c) => c.includes("docker run") || c.includes("git")));
});

test("a ref that does not give a commit id is never passed on", async () => {
  const noCommit = fakeTools({
    "rev-parse --verify": () => {
      throw new ToolError("git ended with code 1", "exit", "");
    },
  });
  const a = await buildApk(await request(noCommit));
  assert.equal(a.error, "build_failed");
  assert.match(a.message, /no commit yet/);
  const odd = fakeTools({ "rev-parse --verify": { stdout: "HEAD --output=/tmp/x\n", stderr: "" } });
  const b = await buildApk(await request(odd));
  assert.equal(b.error, "build_unavailable");
  // Host side failures never carry their detail to the agent.
  assert.ok(!b.message.includes("commit id") && b.message.includes("run log"));
  for (const tools of [noCommit, odd]) assert.ok(!tools.calls.some((c) => c.includes("docker run") || c.includes("archive")));
});

test("a build file the host can not read stops the build without naming the host path", async () => {
  const tools = fakeTools();
  const result = await buildApk(await request(tools, { buildFiles: [{ host: "/nonexistent/secret-place/.env", path: ".env.dev" }] }));
  assert.equal(result.error, "build_unavailable");
  assert.match(result.message, /\.env\.dev/);
  assert.ok(!result.message.includes("secret-place"));
  assert.ok(!tools.calls.some((c) => c.includes("docker run")));
});

test("running out of time is its own answer, and the container is still removed", async () => {
  const tools = fakeTools({
    "flutter pub get": async () => {
      await new Promise((r) => setTimeout(r, 350));
      throw new ToolError("docker exec ran out of time", "timeout", "");
    },
  });
  const r = await request(tools);
  r.settings = { ...r.settings, deadlineMs: 300 };
  const result = await buildApk(r);
  assert.equal(result.error, "build_timeout");
  assert.ok(tools.calls.some((c) => c.includes("docker rm --force --volumes")));
});

test("a stopped run ends the build as build_stopped and removes the container", async () => {
  const stop = new AbortController();
  const tools = fakeTools({
    "flutter pub get": () => {
      stop.abort();
      throw new ToolError("docker exec was stopped", "abort", "");
    },
  });
  const result = await buildApk(await request(tools, {}, { signal: stop.signal }));
  assert.equal(result.error, "build_stopped");
  assert.ok(tools.calls.some((c) => c.includes("docker rm --force --volumes")));
});

test("what the container puts at the APK path is checked before it counts as built", async () => {
  const tools = fakeTools({ tar: tarEntry("app-debug.apk", "2") });
  const r = await request(tools);
  const result = await buildApk(r);
  assert.equal(result.error, "build_failed");
  assert.match(result.message, /link/);
  assert.equal(await lstat(path.join(r.outDir, "app.apk")).catch(() => null), null);
});

test("leftover build containers are found by label and removed with their volumes", async () => {
  const tools = fakeTools({ "docker ps": { stdout: "0a1b2c3d4e5f\nnot an id; rm -rf\n9f8e7d6c5b4a\n", stderr: "" } });
  assert.equal(await removeBuildContainers(tools, "ABC-1"), 2);
  assert.ok(tools.calls[0].includes("label=crewlead.role=app-build") && tools.calls[0].includes("label=crewlead.run=ABC-1"));
  // Another crewlead on the same Docker may have a run with the same id.
  assert.match(tools.calls[0], /label=crewlead\.instance=[0-9a-f]{12}/);
  assert.equal(tools.calls[1], "docker rm --force --volumes 0a1b2c3d4e5f 9f8e7d6c5b4a");
  const none = fakeTools();
  assert.equal(await removeBuildContainers(none), 0);
  assert.equal(none.calls.length, 1);
  assert.match(none.calls[0], /label=crewlead\.instance=[0-9a-f]{12}/);
});

test("a commit the host already fetched is built as that commit, checked like a branch", async () => {
  const other = "f".repeat(40);
  const tools = fakeTools({ "rev-parse --verify": (c) => ({ stdout: `${c.args.at(-1).replace("^{commit}", "")}\n`, stderr: "" }) });
  const result = await buildApk(await request(tools, {}, { commit: other, env: { HTTPS_PROXY: "http://172.30.0.2:3128" } }));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.sha, other);
  const resolve = tools.calls.find((c) => c.includes("rev-parse --verify"));
  assert.ok(resolve.endsWith(`--end-of-options ${other}^{commit}`), resolve);
  // The branch name is never asked for: what the host holds is what is built.
  assert.ok(!tools.calls.some((c) => c.includes("refs/heads/")));
  assert.ok(tools.calls.some((c) => c.includes(`archive --format=tar ${other}`)));
  assert.ok(tools.calls.some((c) => c.startsWith("docker run") && c.includes("--env HTTPS_PROXY=http://172.30.0.2:3128")));

  const bad = await buildApk(await request(fakeTools(), {}, { commit: "main; rm -rf /" }));
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "build_unavailable");
});
