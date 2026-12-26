// The lead reads its own checkout of the base branch, the code the agents
// start from. The owner's working copy may sit on any branch and holds .env
// files; this one has neither problem.

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { failureText } from "../lib/guards.mts";

const exec = promisify(execFile);
const FRESH_MS = 60_000;

export function leadCheckout({ repo, dir, branch }: { repo: string; dir: string; branch: string }): (inUse: boolean) => Promise<string> {
  let last = 0;
  let busy: Promise<void> | null = null;
  // The project's own hooks must not run here: they may link in .env files.
  const git = (cwd: string, args: string[]) => exec("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { timeout: 120_000 });

  async function refresh(inUse: boolean): Promise<void> {
    const exists = await stat(path.join(dir, ".git")).catch(() => null);
    // Files must not change under a turn that is reading them.
    if (exists && (inUse || Date.now() - last < FRESH_MS)) return;
    // Offline: the last fetched state is still a good answer.
    await git(repo, ["fetch", "--quiet", "origin", branch]).catch((err: unknown) => console.warn(`lead checkout: ${failureText(err).trim().split("\n")[0]}`));
    if (exists) await git(dir, ["checkout", "--quiet", "--force", "--detach", `origin/${branch}`]);
    else {
      await git(repo, ["worktree", "prune"]);
      await git(repo, ["worktree", "add", "--quiet", "--detach", dir, `origin/${branch}`]);
    }
    last = Date.now();
  }

  return async (inUse) => {
    busy ??= refresh(inUse).finally(() => (busy = null));
    await busy;
    return dir;
  };
}
