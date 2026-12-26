// Who is the owner. A request is the owner's only when it carries a session
// cookie that this server handed out for the pairing token. Headers such as
// Host or a Tailscale login can be set by any client, so on their own they
// prove nothing; the login only narrows down who may use a paired browser.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { asList, dig, errorCode, isRecord } from "../lib/guards.mts";

/** All this file reads of a request: its headers. */
type HasHeaders = { headers: IncomingHttpHeaders };

interface Session {
  createdAt: string | null;
  expiresAt: number;
}

export const COOKIE_NAME = "crewlead_session";
export const SECRET_FILE = "owner-secret";
export const SESSIONS_FILE = "sessions.json";

const SESSION_MS = 180 * 24 * 60 * 60 * 1000;
// Pairing again drops the oldest: a handful of browsers is all one owner has.
const MAX_SESSIONS = 20;
const RELOAD_EVERY_MS = 2000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const COOKIE_RE = /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/;
const TICKET_RE = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{43})$/;
// A ticket ends on a fixed 6 hour mark and lives 6 to 12 hours, so every
// answer inside one window names the same address and an open report does
// not reload on each poll.
const TICKET_STEP_MS = 6 * 60 * 60 * 1000;

const sha = (text: string) => createHash("sha256").update(text).digest();
const mac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest("base64url");

// Both sides are hashed first, so length never leaks and never throws.
const sameText = (a: unknown, b: unknown) => timingSafeEqual(sha(String(a)), sha(String(b)));

const header = (req: HasHeaders, name: string): string => {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(",") : (value ?? "");
};

/** True when a proxy (tailscale serve or any other) passed the request on. */
export function isProxied(req: HasHeaders): boolean {
  return Boolean(
    header(req, "x-forwarded-for") || header(req, "forwarded") || header(req, "x-forwarded-host") || header(req, "x-forwarded-proto"),
  );
}

/** The browser spoke HTTPS to the proxy in front, so a Secure cookie will stick. */
export function isHttps(req: HasHeaders): boolean {
  if (header(req, "x-forwarded-proto").split(",")[0].trim().toLowerCase() === "https") return true;
  return /(^|[;,\s])proto=https($|[;,\s])/i.test(header(req, "forwarded"));
}

const hostName = (host: unknown) => String(host ?? "").replace(/:\d+$/, "").toLowerCase();

// Blocks DNS rebinding: a web page cannot point its own hostname at
// 127.0.0.1 and talk to the dashboard. With `publicHost` set, only that exact
// tailnet name passes; without it any ts.net name does.
export function hostAllowed(host: unknown, publicHost: string | null = null): boolean {
  const name = hostName(host);
  if (!name) return false;
  if (name === "127.0.0.1" || name === "localhost") return true;
  return publicHost ? name === publicHost.toLowerCase() : name.endsWith(".ts.net");
}

// Browsers always send Origin on a cross site POST, so a state change from
// another site never passes.
export function sameOrigin(req: HasHeaders): boolean {
  const origin = header(req, "origin");
  let originHost = null;
  try {
    originHost = origin ? new URL(origin).host : null;
  } catch {
    // "null" or a garbage Origin is treated as cross site.
  }
  return Boolean(originHost) && originHost === header(req, "host");
}

function cookiesNamed(req: HasHeaders, name: string): string[] {
  const out: string[] = [];
  for (const part of header(req, "cookie").split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === name) out.push(part.slice(at + 1).trim());
  }
  return out;
}

export class OwnerAuth {
  #dir: string | null;
  #allowed: string[];
  #now: () => number;
  #secret = "";
  #cookieKey: Buffer = Buffer.alloc(0);
  #ticketKey: Buffer = Buffer.alloc(0);
  #sessions = new Map<string, Session>();
  // What the two files looked like when they were last read, each on its own:
  // writing the sessions must never count as having read a new secret.
  #seenSecret = "";
  #seenSessions = "";
  #checkedAt = 0;

  /** `dir` null keeps everything in memory (demo and tests). */
  constructor({ dir, allowedLogins = [], now = Date.now }: { dir: string | null; allowedLogins?: string[]; now?: () => number }) {
    this.#dir = dir;
    this.#allowed = allowedLogins.map((s) => s.trim().toLowerCase()).filter(Boolean);
    this.#now = now;
    this.#load();
  }

  /** The pairing token. Only ever shown to the owner at the computer. */
  get token(): string {
    return this.#secret;
  }

  #files(dir: string) {
    return { secret: path.join(dir, SECRET_FILE), sessions: path.join(dir, SESSIONS_FILE) };
  }

  #setSecret(secret: string) {
    this.#secret = secret;
    // Separate keys, so a report ticket can never be replayed as a cookie.
    this.#cookieKey = createHmac("sha256", secret).update("crewlead session v1").digest();
    this.#ticketKey = createHmac("sha256", secret).update("crewlead report v1").digest();
  }

  #load() {
    const dir = this.#dir;
    if (!dir) {
      if (!this.#secret) this.#setSecret(randomBytes(32).toString("base64url"));
      return;
    }
    const files = this.#files(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Taken before the read: a reset that lands in between leaves these
    // stale, so the next look reads again. The other order would pair the
    // old secret in memory with the new file's stamp, for good.
    const seenSecret = this.#stamp(files.secret);
    const seenSessions = this.#stamp(files.sessions);
    let secret: string | null = null;
    try {
      const text = readFileSync(files.secret, "utf8").trim();
      if (TOKEN_RE.test(text)) secret = text;
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    if (!secret) {
      secret = randomBytes(32).toString("base64url");
      const tmp = `${files.secret}.${process.pid}.tmp`;
      writeFileSync(tmp, `${secret}\n`, { mode: 0o600 });
      renameSync(tmp, files.secret);
    }
    // An older file may have been made with a wider umask.
    chmodSync(files.secret, 0o600);
    this.#setSecret(secret);
    this.#sessions = new Map();
    try {
      const saved: unknown = JSON.parse(readFileSync(files.sessions, "utf8"));
      for (const s of asList(dig(saved, "sessions"))) {
        if (!isRecord(s) || typeof s.id !== "string" || typeof s.expiresAt !== "number" || !Number.isFinite(s.expiresAt)) continue;
        this.#sessions.set(s.id, { createdAt: typeof s.createdAt === "string" ? s.createdAt : null, expiresAt: s.expiresAt });
      }
    } catch (err) {
      // No file yet, or a torn one: nobody is paired, which fails closed.
      if (errorCode(err) !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
    }
    this.#seenSecret = seenSecret;
    this.#seenSessions = seenSessions;
  }

  #stamp(file: string): string {
    try {
      const s = statSync(file);
      return `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch {
      return "none";
    }
  }

  // `npm run pair -- --reset` changes the files while the server runs. A
  // plain request looks at most every two seconds; pairing passes `now`,
  // because a session opened on an old secret would undo the reset.
  #refresh({ now = false } = {}) {
    const dir = this.#dir;
    if (!dir || (!now && this.#now() - this.#checkedAt < RELOAD_EVERY_MS)) return;
    this.#checkedAt = this.#now();
    const files = this.#files(dir);
    if (this.#stamp(files.secret) !== this.#seenSecret || this.#stamp(files.sessions) !== this.#seenSessions) this.#load();
  }

  // False when the secret on disk is no longer the one in memory: the
  // sessions in memory belong to the old secret and must not be written back.
  #save(): boolean {
    const dir = this.#dir;
    if (!dir) return true;
    const files = this.#files(dir);
    if (this.#stamp(files.secret) !== this.#seenSecret) {
      this.#load();
      return false;
    }
    const tmp = `${files.sessions}.${process.pid}.tmp`;
    const list = [...this.#sessions].map(([id, s]) => ({ id, ...s }));
    writeFileSync(tmp, JSON.stringify({ sessions: list }, null, 2), { mode: 0o600 });
    renameSync(tmp, files.sessions);
    // Only the sessions stamp moves. A reset that landed during the write
    // leaves the secret stamp stale, so the next request reads the new secret
    // and every cookie of the old one stops working.
    this.#seenSessions = this.#stamp(files.sessions);
    return true;
  }

  checkToken(candidate: unknown): boolean {
    this.#refresh();
    return this.#matches(candidate);
  }

  #matches(candidate: unknown): boolean {
    return typeof candidate === "string" && TOKEN_RE.test(candidate) && sameText(candidate, this.#secret);
  }

  /**
   * Opens a session for the holder of the pairing token and returns the
   * cookie value for it, or null when the token is not the current one.
   * The token is checked again here, against the files as they are now.
   */
  openSession(token: unknown): string | null {
    this.#refresh({ now: true });
    if (!this.#matches(token)) return null;
    const now = this.#now();
    for (const [id, s] of this.#sessions) if (s.expiresAt <= now) this.#sessions.delete(id);
    while (this.#sessions.size >= MAX_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }
    const sid = randomBytes(24).toString("base64url");
    // Only a hash is stored: the sessions file alone opens nothing.
    this.#sessions.set(sha(sid).toString("hex"), { createdAt: new Date(now).toISOString(), expiresAt: now + SESSION_MS });
    if (!this.#save()) return null;
    return `${sid}.${mac(this.#cookieKey, sid)}`;
  }

  hasSession(req: HasHeaders): boolean {
    this.#refresh();
    for (const value of cookiesNamed(req, COOKIE_NAME)) {
      const m = COOKIE_RE.exec(value);
      if (!m || !sameText(m[2], mac(this.#cookieKey, m[1]))) continue;
      const session = this.#sessions.get(sha(m[1]).toString("hex"));
      if (session && session.expiresAt > this.#now()) return true;
    }
    return false;
  }

  /** Why this request's Tailscale login may not act, or null when it may. */
  loginProblem(req: HasHeaders): "login_not_allowed" | "login_missing" | null {
    const login = header(req, "tailscale-user-login").trim().toLowerCase();
    if (login) return this.#allowed.includes(login) ? null : "login_not_allowed";
    // Through the proxy without a login: a shared node or a funnel visitor.
    if (this.#allowed.length && isProxied(req)) return "login_missing";
    return null;
  }

  who(req: HasHeaders): { ok: true; actor: string } | { ok: false; status: number; error: string; message: string } {
    if (!this.hasSession(req)) {
      return { ok: false, status: 401, error: "not_paired", message: "This browser is not paired. Run npm run pair on the computer and open the link." };
    }
    const problem = this.loginProblem(req);
    if (problem) return { ok: false, status: 403, error: problem, message: "This Tailscale login is not in ALLOWED_LOGINS." };
    return { ok: true, actor: header(req, "tailscale-user-login").trim().toLowerCase() || "local" };
  }

  cookieHeader(value: string, { secure }: { secure: boolean }): string {
    return `${COOKIE_NAME}=${value}; Max-Age=${Math.floor(SESSION_MS / 1000)}; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
  }

  // A report page runs in a sandboxed frame, and a browser sends no strict
  // cookie from there. Its pictures and video are fetched with this short
  // lived ticket in the path instead, good for that one report only.
  reportTicket(issueId: string): string {
    const end = (Math.floor(this.#now() / TICKET_STEP_MS) + 2) * TICKET_STEP_MS;
    const exp = Math.floor(end / 1000).toString(36);
    return `${exp}.${mac(this.#ticketKey, `${issueId}\n${exp}`)}`;
  }

  checkReportTicket(issueId: string, ticket: unknown): boolean {
    this.#refresh();
    const m = TICKET_RE.exec(String(ticket));
    if (!m || !sameText(m[2], mac(this.#ticketKey, `${issueId}\n${m[1]}`))) return false;
    return parseInt(m[1], 36) * 1000 > this.#now();
  }
}

/** Unpairs every browser: a new token, and no sessions. For `npm run pair -- --reset`. */
export function resetOwner(dir: string): OwnerAuth {
  rmSync(path.join(dir, SECRET_FILE), { force: true });
  rmSync(path.join(dir, SESSIONS_FILE), { force: true });
  return new OwnerAuth({ dir });
}

/**
 * Counts failures only, in a fixed window. `fail()` notes one and says
 * whether it is still within the budget. Nothing here ever refuses a caller:
 * the owner's correct token keeps working while somebody else guesses.
 */
export function failureBudget({ max, windowMs, now = Date.now }: { max: number; windowMs: number; now?: () => number }) {
  let start = 0;
  let count = 0;
  return {
    fail(): "ok" | "first_over" | "over" {
      const at = now();
      if (at - start >= windowMs) {
        start = at;
        count = 0;
      }
      count += 1;
      return count <= max ? "ok" : count === max + 1 ? "first_over" : "over";
    },
  };
}

// Fixed window counter per key. Enough to stop one caller from making the
// server spend money or processes in a loop; it is not a fairness scheme.
export function rateLimiter(now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  /** 0 when allowed, else the seconds to wait. */
  return (key: string, max: number, windowMs: number): number => {
    const at = now();
    const w = windows.get(key);
    if (!w || at - w.start >= windowMs) {
      windows.set(key, { start: at, count: 1 });
      return 0;
    }
    if (w.count < max) {
      w.count += 1;
      return 0;
    }
    return Math.max(1, Math.ceil((w.start + windowMs - at) / 1000));
  };
}
