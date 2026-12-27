// The phone after a run: it stays on, with the run's sandbox and backend, so
// the owner can use the app from the dashboard. This file holds the rule for
// when that ends and the note that tells the dashboard where the phone is.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { isRecord, isString } from "./guards.mts";
import { processStart } from "./phone-queue.mts";

export type HoldEnd = "stopped" | "merged" | "closed" | "continued" | "gave_way" | "time_up" | "phone_gone";

export interface HoldLook {
  now: number;
  since: number;
  /** The owner's last tap, key or look at the screen. */
  lastUse: number;
  /** Runs in line for the phone. */
  waiting: number;
  /** After this long without the owner, a waiting run gets the phone. */
  idleMs: number;
  /** The longest a phone stays on after its run, used or not. */
  maxMs: number;
  stopping: boolean;
  merged: boolean;
  /** The pull request was closed without a merge. */
  closed: boolean;
  /** The run was started again, or its file is gone. */
  continued: boolean;
  phoneRunning: boolean;
}

/** Why the hold is over, or null while it goes on. First match wins. */
export function holdEnd(l: HoldLook): HoldEnd | null {
  if (l.stopping) return "stopped";
  if (!l.phoneRunning) return "phone_gone";
  if (l.merged) return "merged";
  if (l.closed) return "closed";
  if (l.continued) return "continued";
  if (l.waiting > 0 && l.now - l.lastUse >= l.idleMs) return "gave_way";
  if (l.now - l.since >= l.maxMs) return "time_up";
  return null;
}

export const HOLD_END_TEXT: Record<HoldEnd, string> = {
  stopped: "stopped from the dashboard",
  merged: "the pull request was merged",
  closed: "the pull request was closed",
  continued: "the run was started again",
  gave_way: "another run needed the phone and nobody had used it for a while",
  time_up: "it reached the longest time a phone stays on",
  phone_gone: "the emulator ended",
};

/** What the dashboard needs to reach a held phone. The token never leaves this computer. */
export interface HoldNote {
  issueId: string;
  pid: number;
  /** The process's start time, so a pid handed out again is not taken for it. */
  start: string;
  /** The bridge's unix socket for the owner. Always `holdSocket` of this run. */
  socket: string;
  token: string;
  since: string;
  /** When the phone goes off at the latest. */
  until: string;
}

const ISSUE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
export const holdSocket = (dataDir: string, issueId: string) => path.join(dataDir, "phone", "hold", `${issueId}.sock`);
export const holdFile = (dataDir: string, issueId: string) => path.join(dataDir, "phone", "hold", `${issueId}.json`);

export function writeHoldNote(dataDir: string, note: Omit<HoldNote, "pid" | "start" | "socket">): void {
  const file = holdFile(dataDir, note.issueId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const full: HoldNote = { ...note, socket: holdSocket(dataDir, note.issueId), pid: process.pid, start: processStart(process.pid) ?? "" };
  const tmp = `${file}.${process.pid}.tmp`;
  // It holds the bridge's secret: readable by the owner only, and never half written.
  writeFileSync(tmp, JSON.stringify(full), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function removeHoldNote(dataDir: string, issueId: string): void {
  rmSync(holdFile(dataDir, issueId), { force: true });
}

/** The note of a hold whose process is still alive, or null. Removes nothing. */
export function readHoldNote(dataDir: string, issueId: string, startOf: (pid: number) => string | null = processStart): HoldNote | null {
  if (!ISSUE.test(issueId)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(holdFile(dataDir, issueId), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.issueId !== issueId || typeof raw.pid !== "number") return null;
  if (!isString(raw.start) || !isString(raw.token) || !isString(raw.since) || !isString(raw.until)) return null;
  if (!raw.start || startOf(raw.pid) !== raw.start) return null;
  // The socket is never read from the file: the secret only goes to this run's own place.
  return { issueId, pid: raw.pid, start: raw.start, socket: holdSocket(dataDir, issueId), token: raw.token, since: raw.since, until: raw.until };
}

/** One call to a held phone's bridge, over its unix socket. */
export function callHeldPhone(note: HoldNote, method: "GET" | "POST", route: string, body?: string, timeoutMs = 20_000): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: note.socket,
        method,
        path: route,
        timeout: timeoutMs,
        headers: { authorization: `Bearer ${note.token}`, ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          // A screenshot is a few megabytes at most.
          if (size > 16 * 1024 * 1024) req.destroy(new Error("answer too large"));
          else chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 502, type: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
}
