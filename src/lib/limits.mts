// What one run may not pass: wall clock time per step and per run, and disk.
// Sandcastle only knows an idle timeout, so an agent that keeps printing would
// run forever, and nothing stops one from filling the disk.
//
// Docker has no per container disk quota on the usual overlay storage on
// ext4, so there is none here either. The host measures instead, and stops
// the run when it is over.

import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GB = 1024 ** 3;

export type LimitCode = "step_deadline" | "run_deadline" | "disk" | "disk_free";

export class LimitError extends Error {
  code: LimitCode;
  constructor(code: LimitCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}

// Not kept alive by a limit: a run that ended must be able to exit.
const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms).unref(),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

const minutes = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return `${m} minute${m === 1 ? "" : "s"}`;
};

export interface RunLimits {
  /** The limit that was passed, or null. */
  tripped(): LimitError | null;
  /** Throws the limit that was passed. Call between steps. */
  check(): void;
  /** Ends the run for a reason found elsewhere (the disk watcher). The first reason wins. */
  trip(err: LimitError): void;
  /** Starts a step's clock. The signal aborts when any limit is passed. */
  step(label: string): { signal: AbortSignal; end: () => void };
  /** The run is over: no clock may fire any more. */
  finish(): void;
}

/**
 * The clocks of one run. Passing a limit aborts the step that is running and
 * makes `check()` throw, so the run fails with that reason and its normal
 * cleanup runs. If the run is still there `graceMs` later (a hung cleanup, a
 * host step that does not listen), `onHardStop` ends it the hard way.
 */
export function createRunLimits(o: {
  runMs: number;
  stepMs: number;
  graceMs?: number;
  onHardStop: (err: LimitError) => void;
  timers?: Timers;
}): RunLimits {
  const timers = o.timers ?? realTimers;
  const graceMs = o.graceMs ?? 5 * 60_000;
  let hit: LimitError | null = null;
  let finished = false;
  let current: AbortController | null = null;
  let stepTimer: unknown = null;
  let graceTimer: unknown = null;

  const trip = (err: LimitError) => {
    if (hit || finished) return;
    hit = err;
    current?.abort(err);
    graceTimer = timers.set(() => {
      if (!finished) o.onHardStop(err);
    }, graceMs);
  };

  const runTimer = timers.set(
    () => trip(new LimitError("run_deadline", `The run passed its time limit of ${minutes(o.runMs)} ("sandbox.runMinutes") and was stopped. Its commits so far are kept on the branch.`)),
    o.runMs,
  );

  return {
    tripped: () => hit,
    check() {
      if (hit) throw hit;
    },
    trip,
    step(label) {
      const controller = new AbortController();
      current = controller;
      // A limit passed between two steps must stop the next one at once.
      if (hit) controller.abort(hit);
      timers.clear(stepTimer);
      stepTimer = timers.set(
        () => trip(new LimitError("step_deadline", `The step "${label}" passed its time limit of ${minutes(o.stepMs)} ("sandbox.stepMinutes"), so the run was stopped. Its commits so far are kept on the branch.`)),
        o.stepMs,
      );
      return {
        signal: controller.signal,
        end: () => {
          timers.clear(stepTimer);
          stepTimer = null;
          if (current === controller) current = null;
        },
      };
    },
    finish() {
      finished = true;
      for (const t of [runTimer, stepTimer, graceTimer]) timers.clear(t);
    },
  };
}

// ---- Disk.

export interface DiskSample {
  /** Bytes under the run's own folders on the host (its clone, its build output). Null: could not be measured. */
  hostBytes: number | null;
  /** Bytes the sandbox wrote outside its mounts: installs in its home, /tmp. Null: no container, or not measured. */
  layerBytes: number | null;
  /** Bytes free on the disk that holds the data folder. */
  freeBytes: number | null;
}

const gb = (bytes: number) => (bytes / GB).toFixed(1);

/** Whether a sample is over a limit. An unknown part counts as nothing: a failed measurement must not end a run. */
export function diskVerdict(sample: DiskSample, o: { limitBytes: number; floorBytes: number }): LimitError | null {
  const host = sample.hostBytes ?? 0;
  const layer = sample.layerBytes ?? 0;
  if (host + layer > o.limitBytes) {
    return new LimitError(
      "disk",
      `The run wrote ${gb(host + layer)} GB, over its limit of ${gb(o.limitBytes)} GB ("sandbox.diskGb"): ${gb(host)} GB in its working copy and build output, ${gb(layer)} GB inside the sandbox. It was stopped. Its commits so far are kept on the branch.`,
    );
  }
  if (sample.freeBytes !== null && sample.freeBytes < o.floorBytes) {
    return new LimitError(
      "disk_free",
      `Only ${gb(sample.freeBytes)} GB are free on this computer's disk, under the floor of ${gb(o.floorBytes)} GB ("sandbox.minFreeGb"). The run was stopped so the disk does not fill up. Its commits so far are kept on the branch.`,
    );
  }
  return null;
}

/** Why a run must not start, or null. */
export function freeSpaceProblem(o: { freeBytes: number | null; floorBytes: number; where: string }): string | null {
  if (o.freeBytes === null || o.freeBytes >= o.floorBytes) return null;
  return `Only ${gb(o.freeBytes)} GB are free on the disk that holds ${o.where}. A run needs at least ${gb(o.floorBytes)} GB ("sandbox.minFreeGb"). Free some space, then start it again.`;
}

export type Run = (cmd: string, args: string[], timeoutMs: number) => Promise<string>;

// LC_ALL: the messages of du are read below, so they must not be translated.
const hostRun: Run = async (cmd, args, timeoutMs) => (await exec(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: "C" } })).stdout;

/** Free bytes on the file system of `dir`, or null when it cannot be read. */
export async function freeBytesAt(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    // Gone, or not ours to look at: unknown, which never blocks a run.
    return null;
  }
}

/** Bytes under `dirs`. A folder that is not there counts as nothing. */
export async function folderBytes(dirs: string[], run: Run = hostRun): Promise<number | null> {
  let total = 0;
  for (const dir of dirs) {
    let out: string;
    try {
      // -x: a mount inside the folder is somebody else's disk.
      out = await run("du", ["-skx", "--", dir], 45_000);
    } catch (err) {
      const e = err as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string };
      if (/No such file or directory/.test(e.stderr ?? "") && !String(e.stdout ?? "").trim()) continue;
      // du ends with an error for one unreadable file but still prints the
      // total. Without one (timeout, no du) the size is unknown.
      if (e.killed || !String(e.stdout ?? "").trim()) return null;
      out = String(e.stdout);
    }
    const kb = Number(out.trim().split("\n").pop()?.split("\t")[0]);
    if (!Number.isFinite(kb)) return null;
    total += kb * 1024;
  }
  return total;
}

/** What the run's sandbox wrote into its own layer, by the run's label. */
export async function sandboxLayerBytes(runFilters: string[], run: Run = hostRun): Promise<number | null> {
  try {
    const ids = (await run("docker", ["ps", "--quiet", ...runFilters.flatMap((f) => ["--filter", f])], 15_000)).split("\n").filter((l) => /^[0-9a-f]{6,64}$/.test(l.trim()));
    if (!ids.length) return null;
    let total = 0;
    for (const id of ids) {
      const size = Number((await run("docker", ["inspect", "--size", "--format", "{{.SizeRw}}", id.trim()], 45_000)).trim());
      if (Number.isFinite(size)) total += size;
    }
    return total;
  } catch {
    // The container went away between the two calls, or Docker is busy.
    return null;
  }
}

/**
 * Measures every `everyMs` and calls `onOver` once when a sample is over a
 * limit. Never two measurements at a time: the next one is planned when the
 * last one is done.
 */
export function startDiskWatch(o: {
  everyMs: number;
  measure: () => Promise<DiskSample>;
  limitBytes: number;
  floorBytes: number;
  onOver: (err: LimitError) => void;
  log?: (line: string) => void;
  timers?: Timers;
}): { stop: () => void } {
  const timers = o.timers ?? realTimers;
  let stopped = false;
  let timer: unknown = null;
  const plan = () => {
    timer = timers.set(() => void look(), o.everyMs);
  };
  const look = async () => {
    if (stopped) return;
    try {
      const over = diskVerdict(await o.measure(), o);
      if (stopped) return;
      if (over) {
        stopped = true;
        return o.onOver(over);
      }
    } catch (err) {
      // One bad look is not a reason to stop a run. The next one may work.
      o.log?.(`disk check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    plan();
  };
  plan();
  return {
    stop: () => {
      stopped = true;
      timers.clear(timer);
    },
  };
}

export const gigabytes = (n: number) => n * GB;
