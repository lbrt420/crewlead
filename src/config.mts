// Everything that is about one project or one person lives outside this repo:
//   $CREWLEAD_HOME (default ~/.config/crewlead)
//     config.json    the project: repo, base branch, tracker, sandbox
//     env            secrets, read by the host only
//     sandbox.env    the only secrets a sandbox may see
//     standards.md, sandbox.md, walkthrough.md    text added to the prompts
// Run data goes to `dataDir` (default ~/.local/share/crewlead).

import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { errorCode, isBoolean, isNumber, isRecord, isString, isStringList } from "./lib/guards.mts";
import { resolvePhoneSettings } from "./lib/phone.mts";
import type { CheckerConfig, Config, CredentialKind, EgressConfig, LimitsConfig, PhoneConfig } from "./types.mts";

export const toolDir = path.resolve(import.meta.dirname, "..");
export const demo = Boolean(process.env.CREWLEAD_DEMO);
export const configDir = demo
  ? path.join(toolDir, "demo")
  : path.resolve(process.env.CREWLEAD_HOME ?? path.join(homedir(), ".config", "crewlead"));

const expand = (p: string): string => (p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

function readText(name: string): string {
  try {
    return readFileSync(path.join(configDir, name), "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return "";
    throw err;
  }
}

// What a sandbox may reach (see docs/egress.md). Everything goes through the
// run's gateway; a host that is not listed here is refused.
export const EGRESS_DEFAULTS: EgressConfig = {
  enabled: true,
  // Enough to install packages for a Node or a Dart and Flutter project.
  allow: ["registry.npmjs.org", "pub.dev"],
  // Besides 80 and 443.
  ports: [],
  // What sandbox.env holds: "oauth" for CLAUDE_CODE_OAUTH_TOKEN, "apiKey" for ANTHROPIC_API_KEY.
  credential: "oauth",
  image: "node:22-alpine",
};

// Limits one run may not pass (see lib/limits.mts). The host enforces them.
export const LIMIT_DEFAULTS: LimitsConfig = {
  // Wall clock for one step, and for the whole run.
  stepMinutes: 60,
  runMinutes: 240,
  // What a run may write: its clone, its build output and its sandbox's own layer.
  diskGb: 20,
  // A run does not start, and is stopped, when the disk has less than this left.
  minFreeGb: 10,
  diskCheckSeconds: 60,
  // Build caches and walkthrough work files older than this are removed. 0: never.
  cleanupDays: 0,
};

// The independent check (see docs/checker.md): how much diff goes to the other
// provider, and how long the whole step may take.
export const CHECKER_DEFAULTS: CheckerConfig = { maxDiffKb: 200, timeoutSeconds: 180 };

// What an app build may fetch from when the sandbox has a gateway: package
// hosts for Flutter, Gradle and the Android SDK. Not part of the sandbox's own
// list, so an agent's shell never reaches them.
export const BUILD_ALLOW_DEFAULT = [
  "pub.dev",
  "storage.googleapis.com",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "dl.google.com",
  "maven.google.com",
  "plugins.gradle.org",
  "plugins-artifacts.gradle.org",
  "services.gradle.org",
  "downloads.gradle.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

const HOST_LABEL = /[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?/.source;
// An exact host, or "*.suffix". A bare "*" or an address would open far more than a name.
const HOST_RULE = new RegExp(`^(\\*\\.)?${HOST_LABEL}(\\.${HOST_LABEL})+$`);
export const isHostList = (list: unknown): list is string[] => Array.isArray(list) && list.every((h) => typeof h === "string" && HOST_RULE.test(h) && !/^[\d.]+$/.test(h));

const LIMIT_RANGES: Record<keyof LimitsConfig, [number, number]> = { stepMinutes: [1, 1440], runMinutes: [1, 10080], diskGb: [1, 10000], minFreeGb: [0, 10000], diskCheckSeconds: [10, 3600], cleanupDays: [0, 3650] };
const LIMIT_KEYS = Object.keys(LIMIT_RANGES) as (keyof LimitsConfig)[];

// The limits the owner set, checked. A key with a problem is left out.
function readLimits(sandbox: unknown, problems: string[]): Partial<LimitsConfig> {
  const out: Partial<LimitsConfig> = {};
  for (const key of LIMIT_KEYS) {
    const [min, max] = LIMIT_RANGES[key];
    const value = isRecord(sandbox) ? sandbox[key] : undefined;
    if (value === undefined) continue;
    if (isNumber(value) && value >= min && value <= max) out[key] = value;
    else problems.push(`"sandbox.${key}" must be a number from ${min} to ${max}`);
  }
  return out;
}

/** What is wrong with the limits in the raw "sandbox" of config.json. */
export function limitProblems(sandbox: unknown): string[] {
  const problems: string[] = [];
  readLimits(sandbox, problems);
  return problems;
}

const isPortList = (ports: unknown): ports is number[] => Array.isArray(ports) && ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536);
const isCredentialKind = (v: unknown): v is CredentialKind => v === "oauth" || v === "apiKey";
// Ends up as a docker argument.
const isImageName = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][\w./:@-]*$/i.test(v);

// The raw "sandbox.egress" of config.json, checked. A key with a problem is left out.
function readEgress(egress: unknown, problems: string[]): Partial<EgressConfig> {
  if (egress === undefined) return {};
  if (!isRecord(egress)) {
    problems.push('"sandbox.egress" must be an object');
    return {};
  }
  const out: Partial<EgressConfig> = {};
  const { enabled, allow, ports, credential, image } = egress;
  if (isBoolean(enabled)) out.enabled = enabled;
  else if (enabled !== undefined) problems.push('"sandbox.egress.enabled" must be true or false');
  if (isHostList(allow)) out.allow = allow;
  else if (allow !== undefined) problems.push('"sandbox.egress.allow" must be a list of host names, each exact or like "*.example.com"');
  if (isPortList(ports)) out.ports = ports;
  else if (ports !== undefined) problems.push('"sandbox.egress.ports" must be a list of port numbers');
  if (isCredentialKind(credential)) out.credential = credential;
  else if (credential !== undefined) problems.push('"sandbox.egress.credential" must be "oauth" or "apiKey"');
  if (isImageName(image)) out.image = image;
  else if (image !== undefined) problems.push('"sandbox.egress.image" is not a valid image name');
  return out;
}

/** What is wrong with the raw "sandbox.egress" of config.json. */
export function egressProblems(egress: unknown): string[] {
  const problems: string[] = [];
  readEgress(egress, problems);
  return problems;
}

const isMount = (v: unknown): v is { host: string; sandbox: string } => isRecord(v) && isString(v.host) && isString(v.sandbox);
const isMountList = (v: unknown): v is { host: string; sandbox: string }[] => Array.isArray(v) && v.every(isMount);
// These were never checked before, so a file may hold a number as text.
const isScalar = (v: unknown): v is string | number | boolean => isString(v) || isNumber(v) || isBoolean(v);
const isEnvMap = (v: unknown): v is Record<string, string | number | boolean> => isRecord(v) && Object.values(v).every(isScalar);
const isCount = (v: unknown): v is number | string => isNumber(v) || (isString(v) && v.trim() !== "" && Number.isFinite(Number(v)));
const isReviewBot = (v: unknown): v is { login: string; name: string } => isRecord(v) && isString(v.login) && isString(v.name);

/** Reads config.json's parsed content. Throws with every problem it found. */
export function checkConfig(raw: unknown): Config {
  const problems: string[] = [];
  const top = isRecord(raw) ? raw : {};
  if (!isRecord(raw)) problems.push("the file must hold one JSON object");
  const text = (key: string, re: RegExp): string => {
    const value = top[key];
    if (typeof value === "string" && re.test(value)) return value;
    problems.push(`"${key}" is missing or not valid`);
    return "";
  };
  // A key the code reads without checking it again. Left out, null or false
  // gives the fallback: files written before these checks switch things off so.
  const field = <T, F>(from: Record<string, unknown>, key: string, name: string, is: (v: unknown) => v is T, what: string, fallback: F): T | F => {
    const value = from[key];
    if (value === undefined || value === null || value === false) return fallback;
    if (is(value)) return value;
    problems.push(`"${name}" must be ${what}`);
    return fallback;
  };
  const section = (key: string): Record<string, unknown> => field(top, key, key, isRecord, "an object", {});

  const name = text("name", /^.{1,60}$/);
  const repo = text("repo", /^(\/|~\/)/);
  // These end up in git and shell arguments.
  const baseBranch = text("baseBranch", /^[A-Za-z0-9][\w./-]*$/);
  const issuePrefix = text("issuePrefix", /^[A-Z][A-Z0-9]{0,9}$/);
  const github = text("github", /^[\w.-]+\/[\w.-]+$/);
  if (issuePrefix === "CHAT") problems.push('"issuePrefix" cannot be CHAT, crewlead uses it for work without an issue');

  const rawSandbox = section("sandbox");
  // How many commits of the base branch a sandbox gets. Older history stays out.
  const depth = rawSandbox.cloneDepth;
  if (depth !== undefined && !(isNumber(depth) && Number.isInteger(depth) && depth >= 1)) problems.push('"sandbox.cloneDepth" must be a whole number from 1 up');
  // Optional: the one tailnet name the dashboard answers to, besides this computer.
  const publicHost = top.publicHost;
  if (publicHost != null && (typeof publicHost !== "string" || !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(publicHost))) {
    problems.push('"publicHost" must be a bare host name, like my-pc.example.ts.net');
  }
  const egress = readEgress(rawSandbox.egress, problems);
  const limits = readLimits(rawSandbox, problems);
  const inSandbox = <T, F>(key: string, is: (v: unknown) => v is T, what: string, fallback: F) => field(rawSandbox, key, `sandbox.${key}`, is, what, fallback);

  const phone: PhoneConfig | null = field(top, "phone", "phone", isRecord, "an object or null", null);
  if (phone) {
    if (phone.buildAllow !== undefined && !isHostList(phone.buildAllow)) {
      problems.push('"phone.buildAllow" must be a list of host names, each exact or like "*.example.com"');
    }
    for (const key of ["sdk", "avd", "package"]) if (phone[key] !== undefined && !isString(phone[key])) problems.push(`"phone.${key}" must be text`);
    if (phone.buildNetwork != null && !isString(phone.buildNetwork)) problems.push('"phone.buildNetwork" must be text');
    // The bridge connects to these, and a port given as text would be read as a socket path.
    for (const key of ["port", "apiPort"]) if (phone[key] !== undefined && !isNumber(phone[key])) problems.push(`"phone.${key}" must be a number`);
    // The phone's own keys: names, ports, the wait, and the flag for the unsafe network mode.
    try {
      resolvePhoneSettings(phone, expand);
    } catch (err) {
      const text = (err as Error).message.replace(/^config /, "");
      if (!problems.some((p) => p.startsWith(text.split(" must ")[0]))) problems.push(text);
    }
  }
  const rawServices = section("services");
  const rawIssues = section("issues");
  const isLabelGroups = (v: unknown): v is Record<string, string[]> => isRecord(v) && Object.values(v).every((l) => isStringList(l) && l.length > 0);
  const isWord = <W extends string>(word: W) => (v: unknown): v is W => v === word;
  const rawWeb = field(top, "web", "web", isRecord, "an object or null", null);
  const rawVoice = field(top, "voice", "voice", isRecord, "an object or null", null);
  const rawChecker = section("checker");
  const inRange = (min: number, max: number) => (v: unknown): v is number => isNumber(v) && v >= min && v <= max;

  const config: Config = {
    ...top,
    name,
    baseBranch,
    issuePrefix,
    github,
    repo: expand(repo),
    dataDir: expand(field(top, "dataDir", "dataDir", isString, "a path", "~/.local/share/crewlead")),
    reviewBot: field(top, "reviewBot", "reviewBot", isReviewBot, 'null or { "login": "...", "name": "..." }', null),
    humanOnlyMarker: field(top, "humanOnlyMarker", "humanOnlyMarker", isString, "text", null),
    sensitivePaths: field(top, "sensitivePaths", "sensitivePaths", isStringList, "a list of patterns", []),
    sandbox: {
      ...rawSandbox,
      image: inSandbox("image", isImageName, "an image name", "crewlead:local"),
      memory: inSandbox("memory", isString, 'text like "8g"', "8g"),
      cpus: Number(inSandbox("cpus", isCount, "a number", 4)),
      cloneDepth: isNumber(depth) ? depth : 1,
      install: inSandbox("install", isStringList, "a list of commands", []),
      webInstall: inSandbox("webInstall", isStringList, "a list of commands", []),
      mounts: inSandbox("mounts", isMountList, 'a list of { "host": "...", "sandbox": "..." }', []),
      skills: inSandbox("skills", isStringList, "a list of folders", undefined),
      linkedPaths: inSandbox("linkedPaths", isStringList, "a list of paths", undefined),
      ...LIMIT_DEFAULTS,
      ...limits,
      egress: { ...EGRESS_DEFAULTS, ...egress },
    },
    services: {
      ...rawServices,
      mongo: field(rawServices, "mongo", "services.mongo", isBoolean, "true or false", false),
      sharedMongo: field(rawServices, "sharedMongo", "services.sharedMongo", isBoolean, "true or false", false),
      redis: field(rawServices, "redis", "services.redis", isBoolean, "true or false", false),
      // The sandbox gets text either way.
      env: Object.fromEntries(Object.entries(field(rawServices, "env", "services.env", isEnvMap, "an object of texts", {})).map(([k, v]) => [k, String(v)])),
    },
    issues: {
      template: field(rawIssues, "template", "issues.template", isString, "the name of a tracker template", null),
      status: field(rawIssues, "status", "issues.status", isString, "the name of a status", null),
      assignee: field(rawIssues, "assignee", "issues.assignee", isWord("me"), '"me" or null', null),
      cycle: field(rawIssues, "cycle", "issues.cycle", isWord("current"), '"current" or null', null),
      labels: field(rawIssues, "labels", "issues.labels", isLabelGroups, 'groups of label names, like { "size": ["Small", "Large"] }', {}),
    },
    phone,
    web: rawWeb && {
      ...rawWeb,
      chrome: field(rawWeb, "chrome", "web.chrome", isString, "a path", undefined),
      puppeteerFrom: field(rawWeb, "puppeteerFrom", "web.puppeteerFrom", isString, "a path", undefined),
    },
    voice: rawVoice && { ...rawVoice, id: field(rawVoice, "id", "voice.id", isString, "text", undefined) },
    leadModel: field(top, "leadModel", "leadModel", isString, "a model id", "claude-opus-5-6"),
    checker: {
      maxDiffKb: field(rawChecker, "maxDiffKb", "checker.maxDiffKb", inRange(10, 2000), "a number from 10 to 2000", CHECKER_DEFAULTS.maxDiffKb),
      timeoutSeconds: field(rawChecker, "timeoutSeconds", "checker.timeoutSeconds", inRange(30, 900), "a number from 30 to 900", CHECKER_DEFAULTS.timeoutSeconds),
    },
    publicHost: typeof publicHost === "string" ? publicHost.toLowerCase() : null,
  };
  if (problems.length) throw new Error(`${path.join(configDir, "config.json")}: ${problems.join("; ")}`);
  return config;
}

// The run process is started by tmux, which does not carry the server's
// environment, so both read the same file. A real variable wins.
if (!demo) {
  for (const [k, v] of Object.entries(parseEnv(readText("env")))) process.env[k] ??= v;
}

const rawConfig = readText("config.json");
if (!rawConfig) {
  throw new Error(`No config at ${path.join(configDir, "config.json")}. Copy example/ there first, or set CREWLEAD_DEMO=1.`);
}
export const config: Config = checkConfig(JSON.parse(rawConfig));

export const dataDir = demo ? configDir : config.dataDir;
// Logs and issue text can be private, so only this user may read them.
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
export const baseRef = `origin/${config.baseBranch}`;
// Work agreed in a chat may have no tracker issue; it gets a CHAT number.
export const LOCAL_PREFIX = "CHAT";
export const trackerIdRe = new RegExp(`^${config.issuePrefix}-\\d+$`);
export const issueIdRe = new RegExp(`^(${config.issuePrefix}|${LOCAL_PREFIX})-\\d+$`);
export const branchFor = (issueId: string): string => `agent/${issueId.toLowerCase()}`;
export const branchRe = new RegExp(`^agent/(${config.issuePrefix.toLowerCase()}|${LOCAL_PREFIX.toLowerCase()})-\\d+$`);
export const configText = readText;
export const sandboxEnv = () => parseEnv(readText("sandbox.env"));

// Sandcastle also loads <repo>/.sandcastle/.env into every sandbox, and fills
// its empty values from this process, which holds the host's secrets. Returns
// the names in it that sandbox.env does not allow.
export const extraSandboxKeys = (repoEnvText: string, allowed: Record<string, string>): string[] =>
  Object.keys(parseEnv(repoEnvText)).filter((k) => !(k in allowed));
export const hostPath = expand;
