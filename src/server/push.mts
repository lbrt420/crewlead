// Web Push for the home screen app, with no library: VAPID (ES256 JWT) and
// an EMPTY push. Apple or Google only learn "something happened"; the service
// worker then fetches the alert text from this dashboard over the tailnet, so
// issue titles never pass through a push service.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config, configDir, demo } from "../config.mts";
import { asList, isRecord, isString } from "../lib/guards.mts";
import type { RunRecord } from "../types.mts";

interface Keys {
  privateKey: KeyObject;
  publicKey: string;
}

export interface PushSub {
  endpoint: string;
  at?: string;
}

export interface Alert {
  id: string;
  runId: string | null;
  at: string;
  url: string;
  kind: string;
  title: string;
  body: string;
}

/** What push.json holds. */
export interface PushState {
  subs: PushSub[];
  alerts: Alert[];
  // Per run and start time, the kind of alert already sent.
  seen: Record<string, string>;
  seededAt: string | null;
}

const isPushSub = (v: unknown): v is PushSub => isRecord(v) && isString(v.endpoint) && (v.at === undefined || isString(v.at));
const isAlert = (v: unknown): v is Alert =>
  isRecord(v) && isString(v.id) && (v.runId === null || isString(v.runId)) && isString(v.at) && isString(v.url) && isString(v.kind) && isString(v.title) && isString(v.body);

const b64url = (buf: string | Uint8Array) => Buffer.from(buf).toString("base64url");

const KEY_FILE = path.join(configDir, "vapid.json");

// Push services require a contact in the JWT; the dashboard's own address
// avoids putting a personal email in every request.
const SUBJECT = process.env.PUSH_SUBJECT ?? `https://github.com/${config.github}`;

// Only real push services: a subscription is client supplied, and the server
// must never be turned into a request forwarder to arbitrary hosts.
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

// The signing key. Reading never writes: a plain GET must not create state.
// The key is made when the server starts, or when a device subscribes.
export class VapidKeys {
  #made: Promise<Keys> | null = null;
  file: string | null;
  keys: Keys | null;

  /** `file` null keeps the key in memory (demo). */
  constructor(file: string | null) {
    this.file = file;
    this.keys = null;
  }

  async read(): Promise<Keys | null> {
    if (this.keys || !this.file) return this.keys;
    try {
      const saved: unknown = JSON.parse(await readFile(this.file, "utf8"));
      // Node checks the key itself: one that is not a P-256 private key throws here.
      if (isRecord(saved) && isRecord(saved.privateJwk)) this.keys = toKeys(saved.privateJwk);
    } catch {
      // Missing or unreadable: there is no key until ensure() makes one.
    }
    return this.keys;
  }

  ensure(): Promise<Keys> {
    const made = (this.#made ??= (async () => {
      const existing = await this.read();
      if (existing) return existing;
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const privateJwk = privateKey.export({ format: "jwk" });
      if (this.file) {
        await mkdir(path.dirname(this.file), { recursive: true });
        await writeFile(this.file, JSON.stringify({ privateJwk }), { mode: 0o600 });
        await chmod(this.file, 0o600);
      }
      const keys = toKeys(privateJwk);
      this.keys = keys;
      return keys;
    })());
    // A failed write must not be remembered: the next call tries again.
    made.catch(() => (this.#made = null));
    return made;
  }
}

const vapid = new VapidKeys(demo ? null : KEY_FILE);

export const ensurePushKeys = () => vapid.ensure();

function toKeys(privateJwk: JsonWebKey): Keys {
  const privateKey = createPrivateKey({ key: privateJwk, format: "jwk" });
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("The push key is not an elliptic curve key");
  // Browsers want the raw uncompressed point: 0x04 || x || y.
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { privateKey, publicKey: b64url(raw) };
}

/** The public key, or null when no key was made yet. Never creates one. */
export async function publicKey(): Promise<string | null> {
  return (await vapid.read())?.publicKey ?? null;
}

async function vapidHeader(endpoint: string): Promise<string> {
  const { privateKey, publicKey: pub } = await vapid.ensure();
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64url(
    JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT }),
  );
  const data = `${header}.${payload}`;
  const sig = sign("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${data}.${b64url(sig)}, k=${pub}`;
}

// Returns "ok", "gone" (subscription expired: drop it) or "error".
export async function sendEmptyPush(endpoint: string): Promise<"ok" | "gone" | "error"> {
  if (!isPushEndpoint(endpoint)) return "gone";
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: await vapidHeader(endpoint), ttl: "86400", urgency: "high", "content-length": "0" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404 || res.status === 410) return "gone";
    if (!res.ok) {
      console.error(`push ${new URL(endpoint).hostname}: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return "error";
    }
    return "ok";
  } catch (err) {
    console.error(`push failed: ${err instanceof Error ? err.message : err}`);
    return "error";
  }
}

// Subscriptions and sent alerts live in one small JSON file next to the runs.
export class PushStore {
  file: string;
  queue: Promise<unknown>;
  constructor(file: string) {
    this.file = file;
    this.queue = Promise.resolve();
  }

  async read(): Promise<PushState> {
    try {
      const s: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (!isRecord(s)) throw new Error("not a push store");
      // An entry of another shape is dropped: a subscription's address is where the server sends to.
      return {
        subs: asList(s.subs).filter(isPushSub),
        alerts: asList(s.alerts).filter(isAlert),
        seen: isRecord(s.seen) ? Object.fromEntries(Object.entries(s.seen).filter((e): e is [string, string] => isString(e[1]))) : {},
        seededAt: typeof s.seededAt === "string" ? s.seededAt : null,
      };
    } catch {
      return { subs: [], alerts: [], seen: {}, seededAt: null };
    }
  }

  // Serialised read modify write, so two requests never lose each other's change.
  update<T>(fn: (state: PushState) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const state = await this.read();
      const result = await fn(state);
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(tmp, this.file);
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }
}

// What a finished run should tell the owner, or null when nothing changed.
export function alertFor(run: RunRecord): Pick<Alert, "kind" | "title" | "body"> | null {
  if (run.status === "done" && run.artifactUrl) {
    return run.outcome === "needs_human"
      ? { kind: "needs_human", title: `${run.id} needs a human`, body: `Report ready. ${run.title}` }
      : { kind: "ready", title: `${run.id} ready for PR`, body: `Report ready. ${run.title}` };
  }
  if (run.status === "done") return { kind: "done", title: `${run.id} finished`, body: `No report page. ${run.title}` };
  if (run.status === "failed") return { kind: "failed", title: `${run.id} failed`, body: run.error ?? run.title };
  if (run.status === "blocked") return { kind: "blocked", title: `${run.id} is blocked`, body: run.error ?? run.title };
  return null;
}
