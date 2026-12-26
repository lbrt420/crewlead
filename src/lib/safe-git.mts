// Git on this computer, for repos an agent may have written to.
//
// A repo's own `.git/config` can name programs that git then runs (fsmonitor,
// hooks, pagers, ssh, filters, remote helpers). Every host git call that
// touches a run's clone, or brings its objects into the owner's repo, goes
// through here so none of that config is ever obeyed.
//
// Two levels:
//   default            the owner's repo with the owner's config. Hooks and
//                      fsmonitor are off and incoming objects are checked,
//                      but ssh and credential settings keep working.
//   { untrusted: true } the repo itself, or the other end of a local fetch, is
//                      agent written. Local files only, no system config, no
//                      program from config. Use it for plumbing that reads
//                      commits (rev-parse, cat-file, fetch, archive of a
//                      commit id). Never for commands that write a work tree:
//                      `core.worktree` in a hostile config cannot be pinned.

import { execFile, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const SHA_RE = /^[0-9a-f]{40}$/;
/** @param {unknown} value @returns {value is string} */
export const isSha = (value) => typeof value === "string" && SHA_RE.test(value);

// A branch or remote name that is safe as a git argument and inside a refspec.
const REF_PART_RE = /^[A-Za-z0-9][\w./-]*$/;
/** @param {unknown} value @returns {value is string} */
export const isRefName = (value) =>
  typeof value === "string" && value.length <= 200 && REF_PART_RE.test(value) && !value.includes("..") && !value.endsWith(".lock") && !value.endsWith("/") && !value.endsWith(".");

const BASE_CONFIG = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["transfer.fsckObjects", "true"],
  ["fetch.fsckObjects", "true"],
  ["protocol.file.allow", "always"],
  ["protocol.ext.allow", "never"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
];

const UNTRUSTED_CONFIG = [
  ["core.editor", "true"],
  ["sequence.editor", "true"],
  ["core.sshCommand", "false"],
  ["core.askPass", ""],
  ["core.gitProxy", ""],
  ["core.alternateRefsCommand", ""],
  ["credential.helper", ""],
  ["diff.external", ""],
  ["uploadpack.packObjectsHook", ""],
  // A background gc would run with the repo's own config.
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

/**
 * The `-c key=value` flags that go before the git subcommand.
 * @param {{ untrusted?: boolean }} [opts]
 * @returns {string[]}
 */
export function safeGitArgs({ untrusted = false } = {}) {
  return [...BASE_CONFIG, ...(untrusted ? UNTRUSTED_CONFIG : [])].flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

// Left in the environment these would point git at another repo or index.
const SCRUBBED = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_PROXY_COMMAND"];

/**
 * @param {{ untrusted?: boolean, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {NodeJS.ProcessEnv}
 */
export function safeGitEnv({ untrusted = false, env = process.env } = {}) {
  const out = { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  if (!untrusted) return out;
  for (const name of SCRUBBED) delete out[name];
  return {
    ...out,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    // Wins over any protocol.* setting: nothing but local files.
    GIT_ALLOW_PROTOCOL: "file",
    // A hostile config can declare a "promisor" remote; a missing object
    // would then start a fetch from it.
    GIT_NO_LAZY_FETCH: "1",
  };
}

/** The first useful line of a failed git call, for messages to the owner. */
export function gitReason(err) {
  const text = String(err?.stderr || err?.message || err).trim();
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  return lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? "unknown error";
}

const commandLine = (repoDir, args, untrusted) => [...(repoDir ? ["-C", repoDir] : []), ...safeGitArgs({ untrusted }), ...args];

/**
 * Runs git with the neutralising flags and returns its stdout, trimmed.
 * Rejects like execFile does: the error carries `stderr` (see gitReason).
 *
 * @param {string | null} repoDir  Repo to run in; null for commands like `init <dir>`.
 * @param {string[]} args  Subcommand and its arguments.
 * @param {{ untrusted?: boolean, timeout?: number, maxBuffer?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function safeGit(repoDir, args, { untrusted = false, timeout = 120_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const { stdout } = await exec("git", commandLine(repoDir, args, untrusted), { env: safeGitEnv({ untrusted }), timeout, maxBuffer });
  return stdout.trim();
}

/**
 * The same, blocking. Only for signal handlers, where nothing async survives.
 * @param {string | null} repoDir
 * @param {string[]} args
 * @param {{ untrusted?: boolean, timeout?: number }} [opts]
 * @returns {string}
 */
export function safeGitSync(repoDir, args, { untrusted = false, timeout = 20_000 } = {}) {
  return execFileSync("git", commandLine(repoDir, args, untrusted), { env: safeGitEnv({ untrusted }), timeout, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
}

/** A local repo as a URL: git then always talks to it through upload-pack, never by reading its files directly. */
export const gitFileUrl = (dir) => pathToFileURL(dir).href;

// The flags of every fetch between the owner's repo and a clone: one named
// ref, nothing that follows what the other side advertises or configures.
// Not --quiet: it also hides why a ref was rejected.
export const FETCH_FLAGS = ["--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];
