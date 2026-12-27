// One agent phone, many runs: who has it, and who is next.
//
// Every run that wants the phone puts a numbered ticket into one folder. The
// phone belongs to the lowest ticket whose process is alive. There is no lock
// file to break, which is where the usual races live: a ticket of a dead
// process is simply skipped and removed, by anyone, in any order, and a dead
// process never comes back. A process is named by its pid and its start time,
// so a pid the system hands out again is never taken for the old holder.
//
// The run processes and the dashboard are separate programs, so all of this
// is files. A ticket appears by link(), complete or not at all.

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { link, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export interface Ticket {
  seq: number;
  runId: string;
  pid: number;
  // Start time of the process in clock ticks since boot (see /proc/<pid>/stat).
  ticks: string;
  // When the run asked, for the dashboard.
  at: string;
}

export interface QueueDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The start ticks of a live process, or null when no such process runs. */
  startOf(pid: number): string | null;
  self: { pid: number; ticks: string };
  random(): number;
}

const TICKET = /^(\d{16})\.json$/;
const TEMP = /^tmp-/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,40}$/;
const name = (seq: number) => `${String(seq).padStart(16, "0")}.json`;

/**
 * The start ticks of a live process, or null. Only "no such process" and a
 * zombie count as dead: when /proc cannot be read for another reason the
 * process is taken as alive, because a wrong "dead" would hand the phone to
 * a second run.
 */
export function processStart(pid: number): string | null {
  let line: string;
  try {
    line = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? null : "unknown";
  }
  // The name in brackets may hold spaces, so fields count from the last one.
  const f = line.slice(line.lastIndexOf(")") + 2).split(" ");
  return f[0] === "Z" || f[0] === "X" ? null : (f[19] ?? "unknown");
}

export const realDeps = (): QueueDeps => ({
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  startOf: processStart,
  self: { pid: process.pid, ticks: processStart(process.pid) ?? "unknown" },
  random: Math.random,
});

function parseTicket(file: string, text: string): Ticket | null {
  const seq = Number(TICKET.exec(file)?.[1]);
  try {
    const t = JSON.parse(text) as Partial<Ticket>;
    if (!Number.isInteger(seq) || typeof t.runId !== "string" || !RUN_ID.test(t.runId)) return null;
    if (!Number.isInteger(t.pid) || (t.pid as number) < 1 || typeof t.ticks !== "string" || typeof t.at !== "string") return null;
    return { seq, runId: t.runId, pid: t.pid as number, ticks: t.ticks, at: t.at };
  } catch {
    return null;
  }
}

/** Whether the process that wrote the ticket still runs. */
export function ticketAlive(t: Ticket, startOf: QueueDeps["startOf"]): boolean {
  const start = startOf(t.pid);
  if (start === null) return false;
  // "unknown" on either side: the start time could not be read, so only the pid speaks.
  return start === "unknown" || t.ticks === "unknown" || start === t.ticks;
}

export interface QueueState {
  /** The run that has the phone, or null. */
  holder: Ticket | null;
  /** The runs waiting for it, next first. */
  waiting: Ticket[];
}

export type Acquired =
  | { ok: true; ticket: Ticket; waitedMs: number }
  | { ok: false; reason: "timeout" | "stopped"; holder: string | null; waitedMs: number };

export interface AcquireOptions {
  runId: string;
  /** How long to wait in line before giving up. */
  waitMs: number;
  pollMs?: number;
  /** Called when the run starts to wait, and again when the holder changes. */
  onWait?: (holder: string, ahead: number) => void;
  /** Ends the wait early: the run was stopped or passed a limit. */
  shouldStop?: () => boolean;
}

export class PhoneQueue {
  readonly dir: string;
  private readonly deps: QueueDeps;
  private mine: Ticket | null = null;
  private holding = false;

  constructor(dir: string, deps: QueueDeps = realDeps()) {
    this.dir = dir;
    this.deps = deps;
  }

  /** Every ticket in the folder, lowest first. Files that are no ticket are left out. */
  private async list(): Promise<{ tickets: Ticket[]; broken: string[]; temps: string[]; top: number }> {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    const tickets: Ticket[] = [];
    const broken: string[] = [];
    for (const file of files.filter((f) => TICKET.test(f)).sort()) {
      const text = await readFile(path.join(this.dir, file), "utf8").catch(() => null);
      // Gone between the listing and the read: its run gave the phone back.
      if (text === null) continue;
      const ticket = parseTicket(file, text);
      if (ticket) tickets.push(ticket);
      else broken.push(file);
    }
    // The highest number in use, by name: a file that does not read as a ticket still has its number.
    const top = Math.max(0, ...files.map((f) => Number(TICKET.exec(f)?.[1] ?? 0)));
    return { tickets, broken, temps: files.filter((f) => TEMP.test(f)), top };
  }

  /**
   * Who has the phone and who waits. With `prune` the tickets of dead
   * processes are removed on the way. Removing one is right whoever does it
   * and however late, because a number is never given out twice (see enter):
   * the file name can only ever mean that one dead ticket.
   */
  async state(prune = false): Promise<QueueState> {
    const { tickets, broken, temps } = await this.list();
    const live: Ticket[] = [];
    for (const t of tickets) {
      if (ticketAlive(t, this.deps.startOf)) live.push(t);
      else if (prune) await unlink(path.join(this.dir, name(t.seq))).catch(() => {});
    }
    if (prune) {
      // A ticket is linked in whole, so a broken one was not written by this code.
      for (const file of broken) await unlink(path.join(this.dir, file)).catch(() => {});
      for (const file of temps) {
        const info = await stat(path.join(this.dir, file)).catch(() => null);
        if (info && this.deps.now() - info.mtimeMs > 60_000) await unlink(path.join(this.dir, file)).catch(() => {});
      }
    }
    return { holder: live[0] ?? null, waiting: live.slice(1) };
  }

  /**
   * Puts this run's ticket at the end of the line.
   *
   * A number is taken by link(), so two runs never share one. Numbers start
   * at the clock, so one is never used again after its ticket is gone, not
   * even when the folder is empty in between. The second look
   * is what makes the order safe: a ticket that was made from an old listing
   * can land below one that already counts as first. Whoever finds a higher
   * ticket after making its own steps back and goes to the end.
   */
  private async enter(runId: string): Promise<Ticket> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (let tries = 0; tries < 200; tries++) {
      const seq = Math.max((await this.list()).top + 1, Math.floor(this.deps.now()));
      const ticket: Ticket = { seq, runId, pid: this.deps.self.pid, ticks: this.deps.self.ticks, at: new Date(this.deps.now()).toISOString() };
      const temp = path.join(this.dir, `tmp-${ticket.pid}-${Math.floor(this.deps.random() * 1e9)}`);
      await writeFile(temp, JSON.stringify(ticket), { flag: "wx", mode: 0o600 });
      try {
        await link(temp, path.join(this.dir, name(seq)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        continue;
      } finally {
        await unlink(temp).catch(() => {});
      }
      if ((await this.list()).top === seq) return ticket;
      await unlink(path.join(this.dir, name(seq))).catch(() => {});
      // Two runs stepping back for each other must not do so in step.
      await this.deps.sleep(5 + Math.floor(this.deps.random() * 50));
    }
    throw new Error("Could not get a place in the line for the phone");
  }

  /**
   * Waits in line until this run has the phone, or the wait is over. One
   * process holds at most one ticket: a second call while it has the phone
   * answers at once.
   */
  async acquire(o: AcquireOptions): Promise<Acquired> {
    if (!RUN_ID.test(o.runId)) throw new Error("Not a run id");
    const started = this.deps.now();
    const waited = () => this.deps.now() - started;
    if (this.mine && this.holding) return { ok: true, ticket: this.mine, waitedMs: 0 };
    if (o.shouldStop?.()) return { ok: false, reason: "stopped", holder: null, waitedMs: 0 };
    this.mine ??= await this.enter(o.runId);
    const mine = this.mine;
    let told: string | null = null;
    for (;;) {
      const { holder, waiting } = await this.state(true);
      if (holder?.seq === mine.seq) {
        this.holding = true;
        return { ok: true, ticket: mine, waitedMs: waited() };
      }
      // Its ticket is gone: a person removed it, or the folder was emptied.
      // The place in line is lost, so the run goes to the end.
      if (!holder || !waiting.some((t) => t.seq === mine.seq)) {
        this.mine = null;
        const again = await this.acquire({ ...o, waitMs: Math.max(0, o.waitMs - waited()) });
        return { ...again, waitedMs: waited() };
      }
      const reason = o.shouldStop?.() ? "stopped" : waited() >= o.waitMs ? "timeout" : null;
      if (reason) {
        await this.release();
        return { ok: false, reason, holder: holder.runId, waitedMs: waited() };
      }
      if (told !== holder.runId) {
        told = holder.runId;
        o.onWait?.(holder.runId, waiting.findIndex((t) => t.seq === mine.seq) + 1);
      }
      await this.deps.sleep(Math.min(o.pollMs ?? 2_000, Math.max(1, o.waitMs - waited())));
    }
  }

  /** Whether this process has the phone right now, checked against the folder. */
  async holds(): Promise<boolean> {
    if (!this.mine || !this.holding) return false;
    const text = await readFile(path.join(this.dir, name(this.mine.seq)), "utf8").catch(() => null);
    const there = text === null ? null : parseTicket(name(this.mine.seq), text);
    return there !== null && there.pid === this.mine.pid && there.ticks === this.mine.ticks;
  }

  get ticket(): Ticket | null {
    return this.holding ? this.mine : null;
  }

  /** Gives the phone back, or leaves the line. Safe to call twice. */
  async release(): Promise<void> {
    const mine = this.mine;
    this.mine = null;
    this.holding = false;
    if (mine) await unlink(path.join(this.dir, name(mine.seq))).catch(() => {});
  }

  /** The same for a signal handler, where nothing async survives. */
  releaseSync(): void {
    const mine = this.mine;
    this.mine = null;
    this.holding = false;
    if (mine) rmSync(path.join(this.dir, name(mine.seq)), { force: true });
  }
}

/** Who has the phone, for a program that only looks (the dashboard). Removes nothing. */
export function readQueueSync(dir: string, startOf: QueueDeps["startOf"] = processStart): QueueState {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return { holder: null, waiting: [] };
  }
  const live: Ticket[] = [];
  for (const file of files.filter((f) => TICKET.test(f)).sort()) {
    try {
      const ticket = parseTicket(file, readFileSync(path.join(dir, file), "utf8"));
      if (ticket && ticketAlive(ticket, startOf)) live.push(ticket);
    } catch {
      // Gone since the listing.
    }
  }
  return { holder: live[0] ?? null, waiting: live.slice(1) };
}

