// Dashboard settings in <dataDir>/settings.json, changed from
// the Settings page. Read fresh on every use, so a change counts at once.

import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "./lib/guards.mts";
import type { Settings } from "./types.mts";

// Each sandbox may use 8 GB and 4 CPUs, and the agent emulator needs about
// 4 GB more; 3 is what a 30 GB PC can carry next to normal use. All agents
// also share one Max plan, so more at once mostly means hitting limits sooner.
export const MAX_AGENTS_LIMIT = 3;

const DEFAULTS: Settings = {
  autoPr: false,
  maxAgents: Math.min(MAX_AGENTS_LIMIT, Math.max(1, Number(process.env.MAX_AGENTS) || 1)),
};

const file = (dataDir: string) => path.join(dataDir, "settings.json");

// A bad value keeps the previous one rather than resetting it.
function clean(raw: unknown, prev: Settings = DEFAULTS): Settings {
  const s = isRecord(raw) ? raw : {};
  const n = Number(s.maxAgents);
  return {
    autoPr: typeof s.autoPr === "boolean" ? s.autoPr : prev.autoPr,
    maxAgents: Number.isInteger(n) && n >= 1 && n <= MAX_AGENTS_LIMIT ? n : prev.maxAgents,
  };
}

export async function readSettings(dataDir: string): Promise<Settings> {
  try {
    return clean(JSON.parse(await readFile(file(dataDir), "utf8")));
  } catch {
    return { ...DEFAULTS };
  }
}

// Partial update: only the fields given change.
export async function writeSettings(dataDir: string, patch: Partial<Settings>): Promise<Settings> {
  const current = await readSettings(dataDir);
  const next = clean({ ...current, ...patch }, current);
  const target = file(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2));
  await rename(tmp, target);
  return next;
}
