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
  if (problems.length) throw new Error(`${path.join(configDir, "config.json")}: ${problems.join("; ")}`);
  return {
    ...raw,
    repo: expand(raw.repo),
    dataDir: expand(raw.dataDir ?? "~/.local/share/crewlead"),
    reviewBot: raw.reviewBot ?? null,
    humanOnlyMarker: raw.humanOnlyMarker ?? null,
    sensitivePaths: raw.sensitivePaths ?? [],
    sandbox: { image: "crewlead:local", memory: "8g", cpus: 4, install: [], webInstall: [], mounts: [], ...raw.sandbox },
    services: { mongo: false, redis: false, env: {}, ...raw.services },
    phone: raw.phone ?? null,
    web: raw.web ?? null,
    voice: raw.voice ?? null,
    leadModel: raw.leadModel ?? "claude-opus-5-6",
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
