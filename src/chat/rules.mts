// The owner's rules for the lead: the global CLAUDE.md and the project's own.
// Read here because the lead runs without setting sources: those would also
// bring in the owner's hooks, plugins and permissions.

import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { errorCode } from "../lib/guards.mts";

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude");

// A missing file is normal; an unreadable one must not pass as "no rules".
const orNull = (err: unknown): null => {
  if (errorCode(err) === "ENOENT") return null;
  throw err;
};

export async function ownerRules(repo: string, home: string = claudeHome()): Promise<string> {
  const root = await realpath(repo);
  const seen = new Set<string>();
  const parts: string[] = [];
  const sources: [title: string, file: string, inside: string | null][] = [
    ["The owner's rules for every project", path.join(home, "CLAUDE.md"), null],
    ["This project's CLAUDE.md", path.join(root, "CLAUDE.md"), root],
    ["This project's AGENTS.md", path.join(root, "AGENTS.md"), root],
  ];
  for (const [title, file, inside] of sources) {
    const real = await realpath(file).catch(orNull);
    // Often one of the two is a link to the other.
    if (!real || seen.has(real)) continue;
    // A link in the repo must not pull in a file from elsewhere on this computer.
    if (inside && !real.startsWith(inside + path.sep)) continue;
    seen.add(real);
    const text = (await readFile(real, "utf8")).trim();
    if (text) parts.push(`<rules from="${title}">\n${text}\n</rules>`);
  }
  return parts.join("\n\n") || "None.";
}
