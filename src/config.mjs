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

export const toolDir = path.resolve(import.meta.dirname, "..");
export const demo = Boolean(process.env.CREWLEAD_DEMO);
export const configDir = demo
  ? path.join(toolDir, "demo")
  : path.resolve(process.env.CREWLEAD_HOME ?? path.join(homedir(), ".config", "crewlead"));

const expand = (p) => (p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);

/** @param {string} text @returns {Record<string, string>} */
export function parseEnv(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

function readText(name) {
  try {
    return readFileSync(path.join(configDir, name), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

// What a sandbox may reach (see docs/egress.md). Everything goes through the
// run's gateway; a host that is not listed here is refused.
export const EGRESS_DEFAULTS = {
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
export const LIMIT_DEFAULTS = {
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
/** @param {unknown} list */
export const isHostList = (list) => Array.isArray(list) && list.every((h) => typeof h === "string" && HOST_RULE.test(h) && !/^[\d.]+$/.test(h));

/** @param {any} sandbox the raw "sandbox" of config.json @returns {string[]} */
export function limitProblems(sandbox) {
  const problems = [];
  const ranges = { stepMinutes: [1, 1440], runMinutes: [1, 10080], diskGb: [1, 10000], minFreeGb: [0, 10000], diskCheckSeconds: [10, 3600], cleanupDays: [0, 3650] };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const value = sandbox?.[key];
    if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max)) {
      problems.push(`"sandbox.${key}" must be a number from ${min} to ${max}`);
    }
  }
  return problems;
}

/** @param {any} egress the raw "sandbox.egress" of config.json @returns {string[]} */
export function egressProblems(egress) {
  if (egress === undefined) return [];
  if (egress === null || typeof egress !== "object" || Array.isArray(egress)) return ['"sandbox.egress" must be an object'];
  const problems = [];
  const { enabled, allow, ports, credential, image } = egress;
  if (enabled !== undefined && typeof enabled !== "boolean") problems.push('"sandbox.egress.enabled" must be true or false');
  if (allow !== undefined && !isHostList(allow)) {
    problems.push('"sandbox.egress.allow" must be a list of host names, each exact or like "*.example.com"');
  }
  if (ports !== undefined && !(Array.isArray(ports) && ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536))) {
    problems.push('"sandbox.egress.ports" must be a list of port numbers');
  }
  if (credential !== undefined && credential !== "oauth" && credential !== "apiKey") {
    problems.push('"sandbox.egress.credential" must be "oauth" or "apiKey"');
  }
  // Ends up as a docker argument.
  if (image !== undefined && (typeof image !== "string" || !/^[a-z0-9][\w./:@-]*$/i.test(image))) {
    problems.push('"sandbox.egress.image" is not a valid image name');
  }
  return problems;
}

export function checkConfig(raw) {
  const problems = [];
  const text = (key, re) => {
    if (typeof raw[key] !== "string" || !re.test(raw[key])) problems.push(`"${key}" is missing or not valid`);
  };
  text("name", /^.{1,60}$/);
  text("repo", /^(\/|~\/)/);
  // These end up in git and shell arguments.
  text("baseBranch", /^[A-Za-z0-9][\w./-]*$/);
  text("issuePrefix", /^[A-Z][A-Z0-9]{0,9}$/);
  text("github", /^[\w.-]+\/[\w.-]+$/);
  if (raw.issuePrefix === "CHAT") problems.push('"issuePrefix" cannot be CHAT, crewlead uses it for work without an issue');
  // How many commits of the base branch a sandbox gets. Older history stays out.
  const depth = raw.sandbox?.cloneDepth;
  if (depth !== undefined && (!Number.isInteger(depth) || depth < 1)) problems.push('"sandbox.cloneDepth" must be a whole number from 1 up');
  // Optional: the one tailnet name the dashboard answers to, besides this computer.
  if (raw.publicHost != null && (typeof raw.publicHost !== "string" || !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(raw.publicHost))) {
    problems.push('"publicHost" must be a bare host name, like my-pc.example.ts.net');
  }
  problems.push(...egressProblems(raw.sandbox?.egress), ...limitProblems(raw.sandbox));
  if (raw.phone?.buildAllow !== undefined && !isHostList(raw.phone.buildAllow)) {
    problems.push('"phone.buildAllow" must be a list of host names, each exact or like "*.example.com"');
  }
  if (problems.length) throw new Error(`${path.join(configDir, "config.json")}: ${problems.join("; ")}`);
  return {
    ...raw,
    repo: expand(raw.repo),
    dataDir: expand(raw.dataDir ?? "~/.local/share/crewlead"),
    reviewBot: raw.reviewBot ?? null,
    humanOnlyMarker: raw.humanOnlyMarker ?? null,
    sensitivePaths: raw.sensitivePaths ?? [],
    sandbox: { image: "crewlead:local", memory: "8g", cpus: 4, cloneDepth: 1, install: [], webInstall: [], mounts: [], ...LIMIT_DEFAULTS, ...raw.sandbox, egress: { ...EGRESS_DEFAULTS, ...raw.sandbox?.egress } },
    services: { mongo: false, redis: false, env: {}, ...raw.services },
    phone: raw.phone ?? null,
    web: raw.web ?? null,
    voice: raw.voice ?? null,
    leadModel: raw.leadModel ?? "claude-opus-5-6",
    publicHost: raw.publicHost?.toLowerCase() ?? null,
  };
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
export const config = checkConfig(JSON.parse(rawConfig));

export const dataDir = demo ? configDir : config.dataDir;
// Logs and issue text can be private, so only this user may read them.
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
export const baseRef = `origin/${config.baseBranch}`;
// Work agreed in a chat may have no tracker issue; it gets a CHAT number.
export const LOCAL_PREFIX = "CHAT";
export const trackerIdRe = new RegExp(`^${config.issuePrefix}-\\d+$`);
export const issueIdRe = new RegExp(`^(${config.issuePrefix}|${LOCAL_PREFIX})-\\d+$`);
export const branchFor = (issueId) => `agent/${issueId.toLowerCase()}`;
export const branchRe = new RegExp(`^agent/(${config.issuePrefix.toLowerCase()}|${LOCAL_PREFIX.toLowerCase()})-\\d+$`);
export const configText = readText;
export const sandboxEnv = () => parseEnv(readText("sandbox.env"));

// Sandcastle also loads <repo>/.sandcastle/.env into every sandbox, and fills
// its empty values from this process, which holds the host's secrets. Returns
// the names in it that sandbox.env does not allow.
/** @param {string} repoEnvText @param {Record<string, string>} allowed */
export const extraSandboxKeys = (repoEnvText, allowed) =>
  Object.keys(parseEnv(repoEnvText)).filter((k) => !(k in allowed));
export const hostPath = expand;
