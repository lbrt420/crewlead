// The dashboard server. No dependencies.
//
//   npm start
//   npm run demo   (sample data, starts nothing)
//
// Binds to 127.0.0.1 only. Everything but the app shell needs a paired
// browser (see auth.mts): logs can quote code and issue text, and every
// button here spends money or writes to the repo.
// Env: LINEAR_API_KEY (issue picker), ALLOWED_LOGINS (the only Tailscale
// logins a paired browser may come in as, comma separated), MAX_AGENTS (only
// the default for the agents at once setting, which lives in settings.json).

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { prNumberOf, reviewRequest, ReviewError, tryMerge } from "./review.mts";
import { createLinearIssue, trackerFields } from "./filing.mts";
import { continueRun, effectiveRun, endPhoneHold, FEEDBACK_MAX, LaunchError, listLinearIssues, pidAlive, startRun, stopRun, sweepLeftovers, withRunLock } from "./launcher.mts";
import { baseRef, branchFor, config, configDir, configText, dataDir, demo, hostPath, issueIdRe as ISSUE_ID, toolDir, trackerIdRe } from "../config.mts";
import { resolvePhoneSettings } from "../lib/phone.mts";
import { callHeldPhone, readHoldNote } from "../lib/phone-hold.mts";
import { leadCheckout } from "../chat/checkout.mts";
import { demoLead } from "../chat/demo.mts";
import { demoChanges } from "./demo-changes.mts";
import { demoClock } from "./demo-clock.mts";
import { ChangesError, RunChanges } from "./changes.mts";
import { LeadEngine } from "../chat/engine.mts";
import { ChatError, ChatService } from "../chat/service.mts";
import { ChatStore } from "../chat/store.mts";
import { handleRpc, type ToolDeps } from "../chat/tools.mts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { MODELS } from "../models.mts";
import { WorkflowError, WorkflowStore } from "../workflows.mts";
import { PrError, pushAndOpenPr, type Allowed } from "../pr.mts";
import { ProviderError, testProvider } from "../checker/client.mts";
import { CHECK_HELD_MESSAGE } from "../checker/hold.mts";
import { CheckerError, CheckerKeys, KEYS_FILE } from "../checker/keys.mts";
import { CUSTOM_ID } from "../checker/providers.mts";
import { MAX_AGENTS_LIMIT, readSettings, writeSettings } from "../settings.mts";
import { alertFor, ensurePushKeys, isPushEndpoint, publicKey, PushStore, sendEmptyPush, type Alert } from "./push.mts";
import { failureBudget, hostAllowed, isHttps, isProxied, OwnerAuth, rateLimiter, sameOrigin } from "./auth.mts";
import { pairingLinks } from "./pair.mts";
import { listRunners, stopRunners } from "./runners.mts";
import { randomUUID } from "node:crypto";
import { errorText, isIssueSummary, isNumber, isRecord, isString, parseRunRecord } from "../lib/guards.mts";
import type { IssueSummary, Runner, RunnerList, RunRecord, Settings } from "../types.mts";
import type { MergeAnswer } from "./review.mts";

const runsDir = path.join(dataDir, "runs");
const logsDir = path.join(dataDir, "logs");
const eventsDir = path.join(dataDir, "events");
const notesDir = path.join(dataDir, "notes");
const reportsDir = path.join(dataDir, "reports");
const issuesDir = path.join(dataDir, "issues");
const publicDir = path.join(toolDir, "public");
const repoRoot = config.repo;
const allowedLogins = (process.env.ALLOWED_LOGINS ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const port = Number(process.env.PORT ?? 4600);

const AGENT_NAME = /^[a-z]+(-\d+)?$/;
const LOG_TAIL_BYTES = 64 * 1024;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json",
  ".mp4": "video/mp4",
};

// Everything read from the demo's sample files passes through here, so their
// fixed dates are served as recent ones. Real data is never touched.
const sampleDates: <T>(value: T) => T = demo ? demoClock(dataDir) : (value) => value;

async function listRuns(): Promise<RunRecord[]> {
  const files = await readdir(runsDir).catch((): string[] => []);
  const runs = await Promise.all(
    files
      .filter((f) => f.endsWith(".json"))
      // A run file is rewritten while the agent works; a half written read
      // is skipped and picked up on the next poll. So is a file that is not
      // a run: the page and every button act on these fields.
      .map(async (f) => parseRunRecord(await readFile(path.join(runsDir, f), "utf8").catch(() => ""))),
  );
  return runs
    .filter((r) => r !== null)
    // Fixture runs are frozen in time; only real runs get the liveness check.
    .map((r) => (demo ? sampleDates(r) : effectiveRun(r)))
    .map((r) => {
      if (demo || !config.phone) return r;
      const hold = readHoldNote(dataDir, r.id);
      if (hold) return { ...r, phoneHold: { since: hold.since, until: hold.until } };
      // A finished run whose phone is off can get it back with "Open the phone".
      return canOpenPhone(r) ? { ...r, canOpenPhone: true } : r;
    })
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

const EVENTS_MAX_BYTES = 4 * 1024 * 1024;

// Returns the events after line `after`. `next` is the line count to send
// back on the next poll; `reset` tells the page a rerun replaced the feed.
async function readEvents(issueId: string, after: number): Promise<{ next: number; reset: boolean; events: unknown[] }> {
  const handle = await open(path.join(eventsDir, `${issueId}.jsonl`), "r").catch(() => null);
  if (!handle) return { next: 0, reset: after > 0, events: [] };
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, EVENTS_MAX_BYTES);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, 0);
    const text = buf.toString("utf8");
    // Only whole lines: the run may be mid append.
    const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);
    const reset = after > lines.length;
    const from = reset ? 0 : after;
    // Passed on to the page as they are; nothing here reads into them.
    const events: unknown[] = [];
    for (const line of lines.slice(from)) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // A torn line from a crash; skip it.
      }
    }
    return { next: lines.length, reset, events: sampleDates(events) };
  } finally {
    await handle.close();
  }
}

async function readLogTail(issueId: string, agent: string): Promise<string | null> {
  const file = path.join(logsDir, `agent-${issueId.toLowerCase()}-${agent}.log`);
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return null;
  try {
    // Only the tail is read: logs grow for the whole run and are polled every 2s.
    const { size } = await handle.stat();
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, size - length);
    let text = buf.toString("utf8");
    // Drop the partial first line so the tail starts on a clean line.
    if (size > length) text = text.slice(text.indexOf("\n") + 1);
    return sampleDates(text);
  } finally {
    await handle.close();
  }
}

// The demo keeps its token and sessions in memory: nothing is written into
// the demo folder, and every start begins unpaired.
const auth = new OwnerAuth({ dir: demo ? null : configDir, allowedLogins });

// The app loads only its own files. Inline style attributes are set by the
// page's own scripts (animation delays), and the live phone frame is a blob.
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": APP_CSP,
};

// What the browser needs before it can know whether it is paired. Nothing in
// public/ is private; everything else waits behind the owner check.
const SHELL_TYPES = new Set([".html", ".js", ".css", ".svg", ".png", ".ttf", ".woff2", ".webmanifest"]);
function isShellRequest(req: IncomingMessage, pathname: string): boolean {
  if (req.method !== "GET" || pathname.startsWith("/api/") || pathname.startsWith("/reports/")) return false;
  return pathname === "/" || SHELL_TYPES.has(path.extname(pathname).toLowerCase());
}

const limit = rateLimiter();
function tooMany(res: ServerResponse, key: string, max: number, windowMs = 60_000): boolean {
  const wait = limit(key, max, windowMs);
  if (!wait) return false;
  res.setHeader("retry-after", String(wait));
  send(res, 429, { error: "rate_limited", message: `Too many requests. Try again in ${wait} seconds.` });
  return true;
}

// Who did what: one line in the server log and one in audit.jsonl. Only the
// path is kept, never a query string, so a pairing token cannot land here.
const auditFile = demo ? null : path.join(dataDir, "audit.jsonl");
function audit(actor: string, action: string, status: number): void {
  const entry = { at: new Date().toISOString(), actor, action: action.slice(0, 200), status };
  console.log(`audit ${entry.at} ${entry.actor} ${entry.action} ${status}`);
  if (auditFile) appendFile(auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 }).catch((err: unknown) => console.error(`audit: ${errorText(err)}`));
}

const pairFailures = failureBudget({ max: 10, windowMs: 60_000 });

// Pairing: the link from `npm run pair` (GET), or the same token pasted into
// the pairing screen (POST, for a home screen app that cannot open links).
async function pairRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
  const pasted = req.method === "POST";
  if (pasted && !sameOrigin(req)) return send(res, 403, { error: "forbidden" });
  const token = pasted ? (await readJsonObject(req)).token : url.searchParams.get("token");
  const tokenOk = auth.checkToken(token);
  let problem = tokenOk ? auth.loginProblem(req) : "bad_token";
  // Opening the session checks the token once more, against the secret as it
  // is on disk right now: a reset a moment ago must win.
  const session = problem ? null : auth.openSession(token);
  if (!problem && !session) problem = "bad_token";
  if (problem || !session) {
    // Anyone who reaches the port can fail here as often as they like. Past
    // the budget a failure gets a 429 and is no longer logged, so it cannot
    // fill audit.jsonl. A correct token is never held back.
    const spent = pairFailures.fail();
    if (spent === "ok") audit("unpaired", "pair refused", 403);
    else if (spent === "first_over") audit("unpaired", "pair refused, more refusals in this minute are not logged", 429);
    const status = spent === "ok" ? 403 : 429;
    const message =
      problem !== "bad_token"
        ? "This Tailscale login is not in ALLOWED_LOGINS."
        : "This pairing link is not valid. Run npm run pair on the computer for a new one.";
    return pasted ? send(res, status, { error: problem, message }) : send(res, status, `${message}\n`, "text/plain; charset=utf-8");
  }
  res.setHeader("set-cookie", auth.cookieHeader(session, { secure: isHttps(req) }));
  audit(String(req.headers["tailscale-user-login"] ?? "").toLowerCase() || "local", "pair", pasted ? 204 : 303);
  // The redirect takes the token out of the address bar and the history.
  res.writeHead(pasted ? 204 : 303, { "cache-control": "no-store", ...(pasted ? {} : { location: "/" }) });
  res.end();
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8"): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

// Report pages are written by an agent, so they are untrusted. The sandbox
// CSP gives them an opaque origin with scripts off: a page cannot call this
// API (a run start would carry the viewer's Tailscale identity).
// Only the dashboard itself may frame a report.
const REPORT_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; font-src data:; frame-ancestors 'self'";

// Opened as a page of its own (a new tab, or the home screen app, which has
// no back button), a report gets the dashboard's own frame with a way back.
// The report itself loads inside it as a frame, still sandboxed.
function reportShell(issueId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#07201d">
<title>${issueId} report</title>
<link rel="icon" href="/icons/favicon-32.png">
<style>
  html, body { height: 100%; margin: 0; background: #07201d; }
  body { display: flex; flex-direction: column; font: 600 15px/1.2 system-ui, sans-serif; color: #e6f4f1; }
  header {
    display: flex; align-items: center; gap: 12px;
    padding: calc(8px + env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) 8px max(12px, env(safe-area-inset-left));
    border-bottom: 1px solid #123c37;
  }
  a {
    display: inline-flex; align-items: center; gap: 6px; min-height: 44px; padding: 0 14px;
    border-radius: 10px; color: #5eead4; text-decoration: none; background: #0b2b27;
    transition: transform 160ms ease, opacity 160ms ease;
  }
  a:hover { opacity: 0.85; }
  a:active { transform: scale(0.97); }
  a:focus-visible { outline: 2px solid #5eead4; outline-offset: 2px; }
  span { color: #9fbfb9; font-weight: 500; }
  iframe { flex: 1; width: 100%; border: 0; background: #fff; }
</style>
</head>
<body>
<header>
  <a href="/?run=${issueId}">&larr; Dashboard</a>
  <span>${issueId} report</span>
</header>
<iframe src="/reports/${issueId}/index.html" title="${issueId} report"></iframe>
</body>
</html>`;
}

// The Report tab shows the page in a sandboxed frame, which gets no session
// cookie. The run list hands the page the ticket address to frame instead.
function withReportFrame(run: RunRecord): RunRecord & { reportFrameUrl?: string } {
  const m = typeof run.artifactUrl === "string" ? /^\/reports\/([^/]+)\/(?:index\.html)?$/.exec(run.artifactUrl) : null;
  if (!m || !ISSUE_ID.test(m[1])) return run;
  return { ...run, reportFrameUrl: `/reports/${m[1]}/k/${auth.reportTicket(m[1])}/index.html` };
}

const REPORT_FILE = /^[\w.-]+\.(html|png|jpe?g|webp|mp4)$/i;

// For the owner. The page itself is never served from here: the request moves
// on to an address that carries a ticket, because the sandboxed page cannot
// send the session cookie for its own pictures and video.
async function serveReport(res: ServerResponse, issueId: string, file: string, req: IncomingMessage): Promise<void> {
  const name = file || "index.html";
  if (!ISSUE_ID.test(issueId) || !REPORT_FILE.test(name)) {
    return send(res, 404, { error: "not_found" });
  }
  // Browsers mark a top level page load with Sec-Fetch-Dest: document; the
  // dashboard's own Report tab loads it as an iframe and gets the bare page.
  if (name === "index.html" && req?.headers["sec-fetch-dest"] === "document") {
    const exists = await stat(path.join(reportsDir, issueId, name)).catch(() => null);
    if (!exists) return send(res, 404, { error: "not_found" });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-src 'self'; frame-ancestors 'none'",
      "cache-control": "no-store",
    });
    res.end(reportShell(issueId));
    return;
  }
  res.writeHead(302, { location: `/reports/${issueId}/k/${auth.reportTicket(issueId)}/${name}`, "cache-control": "no-store" });
  res.end();
}

// Reached with a ticket in the path, so no cookie is needed. Report pages are
// agent written: every file goes out under the sandbox policy.
async function serveReportFile(req: IncomingMessage, res: ServerResponse, issueId: string, ticket: string, file: string): Promise<void> {
  const name = file || "index.html";
  if (!ISSUE_ID.test(issueId) || !REPORT_FILE.test(name)) return send(res, 404, { error: "not_found" });
  if (!auth.checkReportTicket(issueId, ticket)) {
    return send(res, 401, { error: "ticket_expired", message: "This report link has expired. Open the report from the dashboard again." });
  }
  res.setHeader("content-security-policy", REPORT_CSP);
  res.setHeader("x-frame-options", "SAMEORIGIN");
  // iPhone Safari only plays a video served in byte ranges.
  if (name.endsWith(".mp4")) return serveVideo(req, res, path.join(reportsDir, issueId, name));
  try {
    const body = await readFile(path.join(reportsDir, issueId, name));
    res.writeHead(200, {
      "content-type": MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(body);
  } catch {
    send(res, 404, { error: "not_found" });
  }
}

async function serveVideo(req: IncomingMessage, res: ServerResponse, file: string): Promise<void> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return send(res, 404, { error: "not_found" });
  const size = info.size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req?.headers.range ?? "");
  let start = 0;
  let end = size - 1;
  if (m) {
    if (m[1] === "" && m[2] === "") return send(res, 416, { error: "bad_range" });
    if (m[1] === "") start = Math.max(0, size - Number(m[2]));
    else {
      start = Number(m[1]);
      if (m[2] !== "") end = Math.min(Number(m[2]), size - 1);
    }
    if (start > end || start >= size) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      res.end();
      return;
    }
  }
  res.writeHead(m ? 206 : 200, {
    "content-type": "video/mp4",
    "content-length": end - start + 1,
    "accept-ranges": "bytes",
    ...(m ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    "cache-control": "no-store",
  });
  const fh = await open(file, "r");
  const stream = fh.createReadStream({ start, end });
  stream.on("close", () => fh.close().catch(() => {}));
  // Safari drops range requests mid way; the file must close then too.
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

async function serveStatic(res: ServerResponse, urlPath: string): Promise<void> {
  const rel = urlPath === "/" ? "index.html" : urlPath.slice(1);
  const file = path.resolve(publicDir, rel);
  if (!file.startsWith(publicDir + path.sep)) return send(res, 404, { error: "not_found" });
  try {
    const body = await readFile(file);
    send(res, 200, body, MIME[path.extname(file)] ?? "application/octet-stream");
  } catch {
    send(res, 404, { error: "not_found" });
  }
}

let fixtureSettings: Settings = { autoPr: false, maxAgents: 1 };
// One PR at a time, so a double tap cannot push and open two PRs.
let prLock: Promise<unknown> = Promise.resolve();

async function openPrForRun(issueId: string, allowed: Allowed): Promise<RunRecord> {
  const file = path.join(runsDir, `${issueId}.json`);
  const stored = parseRunRecord(await readFile(file, "utf8").catch(() => ""));
  if (!stored) throw new PrError(404, "run_not_found", `${issueId} has no run`);
  const run = effectiveRun(stored);
  const { url } = await pushAndOpenPr({ repoRoot, run, allowed });
  // The run process has ended (status done), so the server is the only writer.
  const updated: RunRecord = {
    ...run,
    prUrl: url,
    prError: null,
    phases: (run.phases ?? []).map((p) =>
      p.key === "pr"
        ? { ...p, status: "done", summary: "Pushed and opened", finishedAt: new Date().toISOString() }
        : p,
    ),
  };
  await writeFile(`${file}.pr.tmp`, JSON.stringify(updated, null, 2));
  await rename(`${file}.pr.tmp`, file);
  return updated;
}

// What a client sent, parsed and nothing more: every use checks what it reads.
async function readJsonBody(req: IncomingMessage, limit = 2048): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    // A request stream without an encoding set gives buffers.
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(String(part));
    size += chunk.length;
    if (size > limit) throw new LaunchError(413, "too_large", "Body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new LaunchError(400, "bad_json", "Body must be JSON");
  }
}

// For routes that read named fields: a body that is not an object has none.
async function readJsonObject(req: IncomingMessage, limit?: number): Promise<Record<string, unknown>> {
  const body = await readJsonBody(req, limit);
  return isRecord(body) ? body : {};
}

// A note for the agents of a running run. The next phase that starts puts
// every note in its prompt; a phase already working does not see it.
async function addNote(issueId: string, text: string): Promise<{ at: string; text: string }> {
  const at = new Date().toISOString();
  if (demo) return { at, text };
  await mkdir(notesDir, { recursive: true });
  await appendFile(path.join(notesDir, `${issueId}.jsonl`), `${JSON.stringify({ at, text })}\n`);
  await mkdir(eventsDir, { recursive: true });
  await appendFile(path.join(eventsDir, `${issueId}.jsonl`), `${JSON.stringify({ at, type: "note", text, delivered: false })}\n`);
  return { at, text };
}

const runChanges = new RunChanges({ repoRoot });
// "Open the phone" runs the walkthrough step alone, so the run needs one, a
// scope with an app in it, and something built to show.
const canOpenPhone = (r: RunRecord): boolean =>
  ["done", "failed", "stopped"].includes(r.status) &&
  (r.scope === "app" || r.scope === "full stack") &&
  Boolean(r.workflow?.steps.some((s) => s.kind === "walkthrough")) &&
  (r.commits?.length ?? 0) > 0;

// What the walker is told when the owner only wants the phone back.
const PHONE_ONLY = [
  "The owner wants to use the app on the phone themselves. This attempt tests nothing.",
  "In the walkthrough step do only this: start the backend the usual way, build and launch the app through the device bridge, and look once to see that its first screen shows.",
  "Report exactly one check, \"The app opens on the phone\", and finish.",
  "Leave everything running when you finish: the backend, the database and the app. Do not log in, do not change data, do not commit.",
].join(" ");

const getRun = async (id: string): Promise<RunRecord | null> => (await listRuns()).find((r) => r.id === id) ?? null;

// Demo chats are written to a throwaway folder, never into the repo.
// The demo writes nothing into the project folder.
const demoDir = demo ? mkdtempSync(path.join(tmpdir(), "crewlead-demo-")) : null;
const chatStore = new ChatStore(path.join(demoDir ?? dataDir, "chats"));
// The demo keeps keys in memory: nothing is written, and no provider is ever called.
const checkerKeys = new CheckerKeys(demo ? null : path.join(configDir, KEYS_FILE));
const workflowStore = new WorkflowStore(demoDir ?? dataDir, { providerProblem: (id) => checkerKeys.problemFor(id) });
const engine = new LeadEngine({
  store: chatStore,
  port,
  checkout: leadCheckout({ repo: repoRoot, dir: path.join(dataDir, "lead-checkout"), branch: config.baseBranch }),
  model: config.leadModel,
  promptFile: path.join(toolDir, "prompts", "lead-prompt.md"),
  projectName: config.name,
  extraPrompt: configText("lead.md"),
  cacheDir: path.join(dataDir, "cache"),
  lead: demo ? (o) => demoLead(toolDeps, o) : undefined,
});
const chats = new ChatService({
  store: chatStore,
  engine,
  // A reused pid must not hold the news back forever.
  // A run that only keeps its phone on for the owner is as finished as it gets.
  settled: (run) => typeof run.pid !== "number" || !pidAlive(run.pid) || readHoldNote(dataDir, run.id) !== null || Date.now() - Date.parse(run.finishedAt ?? "") > 15 * 60_000,
  fileIssue: demo ? async () => ({ id: "DEMO-21", url: "https://linear.app/" }) : process.env.LINEAR_API_KEY ? createLinearIssue : null,
  stopRunners: async (ids) => {
    if (!demo) return stopRunners(ids, runnerOptions);
    ids.forEach((id) => demoStopped.add(id));
    return Object.fromEntries(ids.map((id) => [id, "stopped"]));
  },
  issueText: (id) => readFile(path.join(issuesDir, `${id}.md`), "utf8").catch(() => null),
  startRun: demo ? async () => ({ id: "DEMO-12" }) : (o) => startRun({ ...o, repoRoot, runsDir, issuesDir }),
});
const runnerOptions = {
  agentAvd: config.phone?.avd ?? null,
  // The Runners page also shows who has the one agent phone and who waits for it.
  phone: config.phone ? { settings: resolvePhoneSettings(config.phone, hostPath), dir: path.join(dataDir, "phone") } : null,
};
const demoStopped = new Set<string>();

// A runner of the demo's sample file: how long it has been up, in place of a start time.
type SampleRunner = Omit<Runner, "startedAt"> & { upSeconds: number };
const isSampleRunner = (v: unknown): v is SampleRunner =>
  isRecord(v) && isString(v.id) && isString(v.kind) && isString(v.label) && isString(v.detail) && isNumber(v.upSeconds) && Array.isArray(v.ports) && v.ports.every(isNumber);

async function currentRunners(): Promise<RunnerList> {
  if (!demo) return listRunners(runnerOptions);
  const sample: unknown = JSON.parse(await readFile(path.join(dataDir, "runners.json"), "utf8"));
  const runners = (Array.isArray(sample) ? sample : []).filter(isSampleRunner);
  return { supported: true, runners: runners.filter((r) => !demoStopped.has(r.id)).map(({ upSeconds, ...r }) => ({ ...r, startedAt: new Date(demoStart - upSeconds * 1000).toISOString() })) };
}

async function demoIssues(): Promise<IssueSummary[]> {
  const all: unknown = JSON.parse(await readFile(path.join(dataDir, "issues.json"), "utf8"));
  return sampleDates((Array.isArray(all) ? all : []).filter(isIssueSummary));
}

const toolDeps: ToolDeps = {
  store: chatStore,
  runners: currentRunners,
  issueIdRe: trackerIdRe,
  newId: randomUUID,
  issues: async (q) => (demo ? demoIssues() : listLinearIssues({ q, all: true })),
  issueFields: demo || !process.env.LINEAR_API_KEY ? null : trackerFields,
  workflows: workflowStore,
  openChat: (o) => chats.open({ kind: "feature", ...o }),
  runs: {
    get: getRun,
    list: listRuns,
    note: async (id, text) => {
      const run = await getRun(id);
      if (run?.status !== "running" && run?.status !== "queued") throw new Error("The agents are not running. Use request_changes.");
      return addNote(id, text);
    },
    continue: (issueId, text, steps) => {
      if (text.length > FEEDBACK_MAX) throw new Error(`Keep it under ${FEEDBACK_MAX} characters`);
      return continueRun({ issueId, text, steps, repoRoot, runsDir });
    },
    stop: (issueId) => stopRun({ issueId, runsDir }),
  },
};

async function workflowRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const [, , , id, action] = url.pathname.split("/");
  if (req.method === "GET" && !id) return send(res, 200, await workflowStore.read());
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
  let saved = null;
  if (!id) saved = await workflowStore.save(await readJsonBody(req, 256 * 1024));
  else if (action === "delete") await workflowStore.remove(id);
  else if (action === "default") await workflowStore.makeDefault(id);
  else return send(res, 404, { error: "not_found" });
  return send(res, 200, { ...(await workflowStore.read()), savedId: saved?.id ?? null });
}

const CHECKER_TEST_MS = 20_000;

// The providers of the independent check and their keys. A key comes in once,
// in the body of a save, and is never sent back: the list only says that one
// is saved and how it ends. The audit line of a change holds the path alone.
async function checkerRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const [, , , , id, action] = url.pathname.split("/");
  const list = async () => ({ providers: await checkerKeys.list(), maxDiffKb: config.checker.maxDiffKb });
  if (req.method === "GET" && !id) return send(res, 200, await list());
  if (req.method !== "POST" || !id) return send(res, 405, { error: "method_not_allowed" });
  if (action === "key") {
    const body = await readJsonObject(req);
    // The owner's own provider is saved with its name and address in one go.
    if (id === CUSTOM_ID && ("name" in body || "baseUrl" in body)) await checkerKeys.setCustom(body);
    else await checkerKeys.setKey(id, body.key);
    return send(res, 200, await list());
  }
  if (action === "remove") {
    if (id === CUSTOM_ID) await checkerKeys.removeCustom();
    else await checkerKeys.removeKey(id);
    return send(res, 200, await list());
  }
  if (action === "test") {
    // Each one is a request to another company with the owner's key.
    if (tooMany(res, "checker:test", 10)) return;
    const provider = await checkerKeys.resolve(id);
    if (!provider) return send(res, 409, { error: "checker_not_ready", message: id === CUSTOM_ID ? "Save the base URL first." : "Save a key first." });
    if (demo) return send(res, 200, { ok: true, message: "The key works. This is the demo, so no request was sent." });
    try {
      return send(res, 200, { ok: true, message: await testProvider(provider, { timeoutMs: CHECKER_TEST_MS }) });
    } catch (err) {
      // Only the client's own wording: it holds no key and no raw answer.
      return send(res, 200, { ok: false, message: err instanceof ProviderError ? err.message : `The request to ${provider.name} failed.` });
    }
  }
  return send(res, 404, { error: "not_found" });
}

async function chatRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const [, , , id, action] = url.pathname.split("/");
  if (req.method === "GET") {
    if (!id) {
      const all = await chatStore.list();
      return send(res, 200, all.map((c) => ({ id: c.id, kind: c.kind, title: c.title, runId: c.runId, planWaiting: c.plan?.status === "waiting", actionWaiting: c.action?.status === "waiting", filedAs: c.plan?.status === "filed" ? c.plan.issueId : null, updatedAt: c.updatedAt, leadAt: c.leadAt ?? null, busy: engine.activity(c.id).busy })));
    }
    const chat = action ? null : await chatStore.get(id);
    if (!chat) return send(res, 404, { error: "chat_not_found", message: "This chat is gone" });
    const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
    const all = await chatStore.messages(id);
    const { sessionId: _, ...shown } = chat;
    return send(res, 200, { chat: { ...shown, canFile: Boolean(chats.fileIssue) }, messages: all.slice(after), next: all.length, activity: engine.activity(id) });
  }
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
  // Every new chat starts a lead, which is a Claude process.
  if (!id && tooMany(res, "chat:new", 20)) return;
  const body = await readJsonObject(req, 64 * 1024);
  if (!id) return send(res, 201, { id: (await chats.open({ kind: body.kind, text: body.text })).id });
  if (action === "messages") return send(res, 201, await chats.send(id, body.text));
  if (action === "plan") {
    const chat = await chats.answerPlan(id, body.planId, body.action, typeof body.workflowId === "string" ? body.workflowId : undefined);
    if (!chat) throw new ChatError(404, "chat_not_found", "This chat is gone");
    return send(res, 200, { plan: chat.plan, runId: chat.runId });
  }
  if (action === "action") return send(res, 200, { action: await chats.answerAction(id, body.actionId, body.answer) });
  if (action === "stop") return send(res, 200, { stopped: engine.stop(id) });
  return send(res, 404, { error: "not_found" });
}

const demoStart = Date.now();

const server = createServer(async (req, res) => {
  try {
    for (const [name, value] of Object.entries(BASE_HEADERS)) res.setHeader(name, value);
    if (!hostAllowed(req.headers.host, config.publicHost)) return send(res, 421, { error: "misdirected" });
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/pair") return await pairRoute(req, res, url);

    // The lead's tools. Only the Claude process of a running turn knows the
    // token, and a proxied request (tailscale serve) is never let in.
    const mcpMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
    if (mcpMatch) {
      if (isProxied(req) || !engine.checkToken(mcpMatch[1], req.headers.authorization)) return send(res, 403, { error: "forbidden" });
      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
      const answer = await handleRpc(toolDeps, mcpMatch[1], await readJsonBody(req, 256 * 1024));
      if (answer) return send(res, 200, answer);
      res.writeHead(202);
      return res.end();
    }

    const ticketMatch = url.pathname.match(/^\/reports\/([^/]+)\/k\/([^/]+)\/([^/]*)$/);
    if (ticketMatch && req.method === "GET") return await serveReportFile(req, res, ticketMatch[1], ticketMatch[2], ticketMatch[3]);

    if (isShellRequest(req, url.pathname)) return await serveStatic(res, url.pathname);

    // The one gate: every route below is the owner's.
    const who = auth.who(req);
    if (!who.ok) {
      // A report link followed from elsewhere arrives without the strict
      // cookie. The app opens that run instead, where the cookie is sent again.
      const linked = req.method === "GET" && req.headers["sec-fetch-dest"] === "document" && url.pathname.match(/^\/reports\/([^/]+)\//);
      if (linked && ISSUE_ID.test(linked[1])) {
        res.writeHead(303, { location: `/?run=${linked[1]}&tab=report`, "cache-control": "no-store" });
        return res.end();
      }
      return send(res, who.status, { error: who.error, message: who.message });
    }
    if (req.method !== "GET") {
      // No CSRF from other sites: a state change must come from this page.
      if (!sameOrigin(req)) return send(res, 403, { error: "forbidden" });
      // Every touch on a held phone would bury the log: only its stop is written down.
      const touch = /^\/api\/runs\/[^/]+\/phone\/(tap|swipe|text|key)$/.test(url.pathname);
      if (!touch) res.on("finish", () => audit(who.actor, `${req.method} ${url.pathname}`, res.statusCode));
    }

    if (req.method === "POST" && url.pathname === "/api/runs") {
      const body = await readJsonObject(req);
      const issueId = String(body.issueId ?? "").toUpperCase();
      if (!trackerIdRe.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      const workflowId = typeof body.workflowId === "string" ? body.workflowId : null;
      // Fixture mode never touches Linear, git or tmux: it only answers like
      // the real server so the UI can be built and tested.
      if (demo) return send(res, ...fixtureStart(issueId));
      const run = await startRun({ issueId, workflowId, repoRoot, runsDir, issuesDir });
      // The agents work either way; without a chat the first message opens one.
      await chats.runStarted(run).catch((err: unknown) => console.error(`chats: ${errorText(err)}`));
      return send(res, 202, run);
    }

    const prMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/pr$/);
    if (req.method === "POST" && prMatch) {
      const issueId = prMatch[1];
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      // Empty body is fine (plain click); "allowSensitive" and "allowCheck"
      // only after the user confirmed the second warning in the UI. Each
      // covers what the page showed: a hold it did not show still holds.
      const body = req.headers["content-length"] === "0" ? {} : await readJsonObject(req).catch((): Record<string, unknown> => ({}));
      const allowSensitive = body.allowSensitive === true;
      const allowCheck = body.allowCheck === true;
      if (demo) {
        const sample = await getRun(issueId);
        if (sample?.prError?.check && !allowCheck) return send(res, 409, { error: "check_held", message: CHECK_HELD_MESSAGE, check: sample.prError.check });
        if (issueId.endsWith("-998") && !allowSensitive) {
          return send(res, 409, {
            error: "sensitive_paths",
            message: "The branch changes files that run in CI or build tooling: .github/workflows/ci.yml, package.json. Read the diff first.",
            files: [{ path: ".github/workflows/ci.yml", reason: "CI" }, { path: "package.json", reason: "packages" }],
            filesTotal: 2,
          });
        }
        if (issueId.endsWith("-999")) return send(res, 502, { error: "push_failed", message: "git push failed: rejected" });
        return send(res, 200, { prUrl: `https://github.com/${config.github}/pull/${issueId.split("-")[1]}` });
      }
      const next = prLock.then(() => openPrForRun(issueId, { sensitive: allowSensitive, check: allowCheck }));
      prLock = next.catch(() => {});
      return send(res, 200, await next);
    }

    // The owner read the report and wants changes: the run continues on its
    // branch with this text as the brief.
    const feedbackMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/feedback$/);
    if (req.method === "POST" && feedbackMatch) {
      const issueId = feedbackMatch[1];
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      const body = await readJsonObject(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return send(res, 400, { error: "empty_feedback", message: "Write what should change first" });
      if (text.length > FEEDBACK_MAX) {
        return send(res, 400, { error: "feedback_too_long", message: `Keep it under ${FEEDBACK_MAX} characters` });
      }
      if (demo) {
        const prev = parseRunRecord(await readFile(path.join(runsDir, `${issueId}.json`), "utf8").catch(() => ""));
        return send(res, 202, { id: issueId, status: "queued", iteration: (prev?.iteration ?? 1) + 1 });
      }
      return send(res, 202, await continueRun({ issueId, text, repoRoot, runsDir }));
    }

    // "Fix review comments": this host reads the review bot's open threads on the
    // run's PR and starts an attempt that fixes them, pushes and then merges.
    const reviewMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/review-fix$/);
    if (req.method === "POST" && reviewMatch) {
      const issueId = reviewMatch[1];
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      const run = parseRunRecord(await readFile(path.join(runsDir, `${issueId}.json`), "utf8").catch(() => ""));
      if (!run) return send(res, 404, { error: "run_not_found", message: `No run for ${issueId}` });
      const prUrl = run.prUrl ?? [...(run.history ?? [])].reverse().find((h) => h.prUrl)?.prUrl ?? null;
      const pr = prNumberOf(prUrl);
      if (!pr || !prUrl) return send(res, 409, { error: "no_pr", message: "This run has no open PR yet. Push it first." });
      if (run.workflow && !run.workflow.steps.some((s) => s.kind === "walkthrough")) {
        return send(res, 409, { error: "no_walkthrough", message: "This run has no walkthrough step, so its fixes cannot merge by themselves. Use Request changes instead." });
      }
      if (demo) return send(res, 202, { id: issueId, status: "queued", iteration: (run.iteration ?? 1) + 1 });
      const { text, threadIds } = await reviewRequest(pr, repoRoot);
      return send(res, 202, await continueRun({ issueId, text, repoRoot, runsDir, ship: { pr, prUrl, threadIds } }));
    }

    // The owner's hands on a phone that a finished run keeps on. The same
    // few commands an agent has, sent on to that run's bridge with its
    // secret, which stays on this computer.
    const phoneMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/phone\/(screen|tap|swipe|text|key|restart|stop|open)$/);
    if (phoneMatch) {
      const [, issueId, what] = phoneMatch;
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      if (what === "open") {
        if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
        if (demo || !config.phone) return send(res, 409, { error: "no_phone", message: "No phone is set up in config.json." });
        const run = await getRun(issueId);
        if (!run) return send(res, 404, { error: "run_not_found", message: `No run for ${issueId}` });
        if (run.phoneHold) return send(res, 409, { error: "phone_on", message: "This run's phone is already on." });
        if (!canOpenPhone(run)) return send(res, 409, { error: "no_phone", message: "This run has no app to show on a phone." });
        return send(res, 202, await continueRun({ issueId, text: PHONE_ONLY, steps: ["walkthrough"], repoRoot, runsDir }));
      }
      const wantsGet = what === "screen";
      if (req.method !== (wantsGet ? "GET" : "POST")) return send(res, 405, { error: "method_not_allowed" });
      const hold = demo ? null : readHoldNote(dataDir, issueId);
      if (!hold) return send(res, 409, { error: "no_phone", message: "This run's phone is off." });
      if (what === "stop") {
        void endPhoneHold(issueId);
        return send(res, 200, { stopping: true });
      }
      const body = wantsGet || what === "restart" ? undefined : JSON.stringify(await readJsonObject(req, 4 * 1024));
      let answer: Awaited<ReturnType<typeof callHeldPhone>>;
      try {
        answer = await callHeldPhone(hold, wantsGet ? "GET" : "POST", what === "restart" ? "/app/restart" : `/${what}`, body);
      } catch {
        return send(res, 502, { error: "phone_unreachable", message: "The phone did not answer." });
      }
      const ok = answer.status >= 200 && answer.status < 300;
      if (wantsGet && ok && answer.type === "image/png") {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        return res.end(answer.body);
      }
      let data: unknown = { error: "failed" };
      try {
        data = JSON.parse(answer.body.toString("utf8"));
      } catch {
        // Not JSON: the plain "failed" stands.
      }
      // The bridge's own refusals of this server (a wrong secret) are no news for the page.
      return send(res, ok ? 200 : answer.status === 400 ? 400 : answer.status === 409 ? 409 : 502, isRecord(data) ? { ok: data.ok, error: data.error, message: data.message, typed: data.typed } : { error: "failed" });
    }

    const stopMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/stop$/);
    if (req.method === "POST" && stopMatch) {
      const issueId = stopMatch[1];
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      if (demo) return send(res, 200, { stopping: true });
      return send(res, 200, await stopRun({ issueId, runsDir }));
    }

    // The owner talks to the lead of a run from the run itself.
    const leadMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/chat$/);
    if (req.method === "POST" && leadMatch) {
      const run = await getRun(leadMatch[1]);
      if (!run) return send(res, 404, { error: "run_not_found", message: `No run for ${leadMatch[1]}` });
      // The first message of a run opens its chat, so it counts as a new one.
      if (tooMany(res, "chat:new", 20)) return;
      const body = await readJsonObject(req, 64 * 1024);
      return send(res, 201, { id: (await chats.sendToRun(run, body.text)).id });
    }

    if (url.pathname === "/api/workflows" || url.pathname.startsWith("/api/workflows/")) return await workflowRoute(req, res, url);

    if (url.pathname === "/api/chats" || url.pathname.startsWith("/api/chats/")) return await chatRoute(req, res, url);

    if (url.pathname === "/api/checker/providers" || url.pathname.startsWith("/api/checker/providers/")) return await checkerRoute(req, res, url);

    if (req.method === "POST" && (url.pathname === "/api/push/subscribe" || url.pathname === "/api/push/unsubscribe")) {
      const body = await readJsonObject(req);
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
      if (!isPushEndpoint(endpoint)) return send(res, 400, { error: "bad_subscription", message: "Not a push service address" });
      if (demo) return send(res, 200, { subscribed: url.pathname.endsWith("/subscribe") });
      const subscribing = url.pathname.endsWith("/subscribe");
      if (subscribing) await ensurePushKeys();
      await pushStore.update((st) => {
        st.subs = st.subs.filter((x) => x.endpoint !== endpoint);
        if (subscribing) st.subs.push({ endpoint, at: new Date().toISOString() });
      });
      return send(res, 200, { subscribed: subscribing });
    }

    if (req.method === "POST" && url.pathname === "/api/push/test") {
      const body = await readJsonObject(req).catch((): Record<string, unknown> => ({}));
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
      if (demo) return send(res, 200, { sent: true });
      const subs = (await pushStore.read()).subs.filter((x) => !endpoint || x.endpoint === endpoint);
      if (!subs.length) return send(res, 409, { error: "not_subscribed", message: "Turn on alerts first" });
      await pushStore.update((st) => {
        st.alerts = [{ id: randomUUID(), runId: null, at: new Date().toISOString(), url: "/", kind: "test", title: "Alerts work", body: "You will get one when a run finishes." }, ...st.alerts].slice(0, 20);
      });
      const results = await Promise.all(subs.map((x) => sendEmptyPush(x.endpoint)));
      return results.includes("ok")
        ? send(res, 200, { sent: true })
        : send(res, 502, { error: "push_failed", message: "The push service refused it. Turn alerts off and on again." });
    }

    if (url.pathname === "/api/settings" && req.method === "POST") {
      const body = await readJsonObject(req);
      const patch: Partial<Settings> = {};
      if ("autoPr" in body) {
        if (typeof body.autoPr !== "boolean") return send(res, 400, { error: "bad_settings", message: "autoPr must be true or false" });
        patch.autoPr = body.autoPr;
      }
      if ("maxAgents" in body) {
        const n = body.maxAgents;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_AGENTS_LIMIT) {
          return send(res, 400, { error: "bad_settings", message: `Agents at once must be 1 to ${MAX_AGENTS_LIMIT}` });
        }
        patch.maxAgents = n;
      }
      if (!Object.keys(patch).length) return send(res, 400, { error: "bad_settings", message: "Nothing to change" });
      if (demo) {
        fixtureSettings = { ...fixtureSettings, ...patch };
        return send(res, 200, { ...fixtureSettings, maxAgentsLimit: MAX_AGENTS_LIMIT });
      }
      return send(res, 200, { ...(await writeSettings(dataDir, patch)), maxAgentsLimit: MAX_AGENTS_LIMIT });
    }

    if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });

    if (url.pathname === "/api/settings") {
      const current = demo ? fixtureSettings : await readSettings(dataDir);
      return send(res, 200, { ...current, maxAgentsLimit: MAX_AGENTS_LIMIT });
    }

    // Every lookup is a request to the tracker with the owner's key.
    if (url.pathname === "/api/linear/issues" && tooMany(res, "linear", 60)) return;

    if (url.pathname === "/api/linear/issues" && demo) {
      const all = await demoIssues();
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const ready = url.searchParams.get("ready") === "1";
      return send(
        res,
        200,
        all.filter(
          (i) =>
            (!q || i.title.toLowerCase().includes(q) || i.id.toLowerCase().includes(q)) &&
            (!ready || i.labels.includes("ready-for-agent")),
        ),
      );
    }

    if (url.pathname === "/api/linear/issues") {
      const issues = await listLinearIssues({
        q: url.searchParams.get("q") ?? "",
        readyOnly: url.searchParams.get("ready") === "1",
      });
      return send(res, 200, issues);
    }

    if (url.pathname === "/api/capabilities") {
      return send(res, 200, {
        project: { name: config.name, issuePrefix: config.issuePrefix, baseBranch: config.baseBranch, reviewBot: config.reviewBot?.name ?? null },
        // Kept for the page: whoever passed the gate is the owner.
        canStartRuns: true,
        linearConfigured: Boolean(process.env.LINEAR_API_KEY || demo),
        maxAgents: demo ? fixtureSettings.maxAgents : (await readSettings(dataDir)).maxAgents,
        models: MODELS,
      });
    }

    if (url.pathname === "/api/runs") return send(res, 200, (await listRuns()).map(withReportFrame));

    if (url.pathname === "/api/runners") return send(res, 200, await currentRunners());

    // Read only: the key is made at start up, never by this request.
    if (url.pathname === "/api/push/key") {
      const key = await publicKey();
      return key
        ? send(res, 200, { publicKey: key })
        : send(res, 503, { error: "push_not_ready", message: "Alerts are not set up yet. Restart the dashboard server and try again." });
    }

    // Read by the service worker when an empty push arrives.
    if (url.pathname === "/api/push/latest") {
      const alerts = demo ? [] : (await pushStore.read()).alerts;
      return send(res, 200, alerts.slice(0, 5));
    }

    // Activity feed: every event after line `after`, so the page only fetches
    // what is new on each poll.
    // The agent phone's latest screen, written by the device bridge on every
    // look and every screenshot the walker takes.
    const liveMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/live\.png$/);
    if (liveMatch) {
      const issueId = liveMatch[1];
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      const file = path.join(dataDir, "live", `${issueId}.png`);
      const [body, info] = await Promise.all([readFile(file).catch(() => null), stat(file).catch(() => null)]);
      if (!body) return send(res, 404, { error: "no_frame" });
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "no-store",
        "x-frame-at": info ? new Date(info.mtimeMs).toISOString() : "",
      });
      return res.end(body);
    }

    const eventsMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/events$/);
    if (eventsMatch) {
      const issueId = eventsMatch[1];
      if (!ISSUE_ID.test(issueId)) return send(res, 400, { error: "bad_issue_id" });
      const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
      return send(res, 200, await readEvents(issueId, after));
    }

    const changesMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/changes(\/file)?$/);
    if (changesMatch) {
      // Each answer is a git process, in the sandbox while the run is live.
      if (changesMatch[2] ? tooMany(res, "changes:file", 300) : tooMany(res, "changes:list", 120)) return;
      const run = await getRun(changesMatch[1]);
      if (!run) return send(res, 404, { error: "run_not_found", message: `No run for ${changesMatch[1]}` });
      const file = url.searchParams.get("path");
      if (demo) return send(res, 200, await demoChanges(run, changesMatch[2] ? file : null, demoStart));
      return send(res, 200, changesMatch[2] ? await runChanges.patch(run, file) : await runChanges.files(run));
    }

    const logMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/logs\/([^/]+)$/);
    if (logMatch) {
      const [, issueId, agent] = logMatch;
      if (!ISSUE_ID.test(issueId) || !AGENT_NAME.test(agent)) {
        return send(res, 400, { error: "bad_request" });
      }
      const log = await readLogTail(issueId, agent);
      return log === null
        ? send(res, 404, { error: "not_found" })
        : send(res, 200, log, "text/plain; charset=utf-8");
    }

    const reportMatch = url.pathname.match(/^\/reports\/([^/]+)\/([^/]*)$/);
    if (reportMatch) return serveReport(res, reportMatch[1], reportMatch[2], req);

    return serveStatic(res, url.pathname);
  } catch (err) {
    if (err instanceof LaunchError || err instanceof ChatError || err instanceof WorkflowError || err instanceof PrError || err instanceof ChangesError || err instanceof ReviewError || err instanceof CheckerError) {
      // A held back push names its files as data: the page lists them with their diffs.
      const held = err instanceof PrError ? { ...(err.files ? { files: err.files, filesTotal: err.filesTotal } : {}), ...(err.check ? { check: err.check } : {}) } : {};
      return send(res, err.status, { error: err.code, message: err.message, ...held });
    }
    console.error(err);
    send(res, 500, { error: "internal" });
  }
});

function fixtureStart(issueId: string): [status: number, body: unknown] {
  if (issueId.endsWith("-999")) {
    return [409, { error: "branch_exists", message: `Branch ${branchFor(issueId)} already exists. Delete it to rerun.` }];
  }
  if (issueId.endsWith("-998")) return [409, { error: "at_capacity", message: "1 of 1 agents busy" }];
  return [202, { id: issueId, title: "Fixture run", branch: branchFor(issueId), base: baseRef,
    status: "queued", startedAt: new Date().toISOString(), finishedAt: null, phases: [], commits: [], prUrl: null, error: null }];
}

// Finished runs become phone alerts. A run counts once per start time, so a
// rerun of the same issue alerts again. The first pass after a fresh store
// only records what already finished, so turning alerts on does not replay
// the whole history.
const pushStore = new PushStore(path.join(dataDir, "push.json"));
const ALERT_EVERY_MS = 5_000;

async function checkForAlerts() {
  const runs = await listRuns();
  // The agent phone shows this run's app once its live frame is newer than
  // the attempt: worth a tap to watch it in the Live tab.
  const liveNow: RunRecord[] = [];
  for (const run of runs) {
    if (run.status !== "running") continue;
    const info = await stat(path.join(dataDir, "live", `${run.id}.png`)).catch(() => null);
    if (info && info.mtimeMs > Date.parse(run.startedAt)) liveNow.push(run);
  }
  const fresh = await pushStore.update((st) => {
    const seeding = !st.seededAt;
    st.seededAt ??= new Date().toISOString();
    const out: Alert[] = [];
    for (const run of runs) {
      const alert = alertFor(run);
      if (!alert) continue;
      const key = `${run.id}@${run.startedAt}`;
      if (st.seen[key]) continue;
      st.seen[key] = alert.kind;
      if (seeding) continue;
      out.push({ id: randomUUID(), runId: run.id, at: new Date().toISOString(), url: `/?run=${run.id}`, ...alert });
    }
    for (const run of liveNow) {
      const key = `live:${run.id}@${run.startedAt}`;
      if (st.seen[key]) continue;
      st.seen[key] = "live";
      if (seeding) continue;
      out.push({
        id: randomUUID(),
        runId: run.id,
        at: new Date().toISOString(),
        url: `/?run=${run.id}&tab=live`,
        kind: "live",
        title: `${run.id} is live`,
        body: `Open the Live tab to watch the walkthrough. ${run.title}`,
      });
    }
    st.alerts = [...out, ...st.alerts].slice(0, 20);
    return out.length && st.subs.length ? [...st.subs] : [];
  });
  for (const sub of fresh) {
    if ((await sendEmptyPush(sub.endpoint)) === "gone") {
      await pushStore.update((st) => {
        st.subs = st.subs.filter((x) => x.endpoint !== sub.endpoint);
      });
    }
  }
}

// Runs that pushed review fixes wait here until their PR can merge. The run
// process has ended, so the server is the only writer of the run file.
const MERGE_EVERY_MS = 60_000;
const MERGE_GIVE_UP_MS = 3 * 60 * 60 * 1000;
let merging = false;
async function checkMerges() {
  if (merging) return;
  merging = true;
  try {
    for (const run of await listRuns()) {
      const { merge, ship } = run;
      if (run.status !== "done" || merge?.status !== "waiting" || !ship?.pr) continue;
      const file = path.join(runsDir, `${run.id}.json`);
      const unchanged = async () => {
        const now = parseRunRecord(await readFile(file, "utf8").catch(() => ""));
        return now && now.startedAt === run.startedAt && now.status === "done" && now.merge?.status === "waiting" ? now : null;
      };
      // A new attempt may have started since the list was read.
      if (!(await unchanged())) continue;
      let found: MergeAnswer;
      if (Date.now() - Date.parse(merge.at) > MERGE_GIVE_UP_MS) {
        found = { status: "stopped", reason: "Waited 3 hours for the review bot and CI" };
      } else {
        found = await tryMerge(ship.pr, repoRoot, { sha: merge.sha, sent: ship.threadIds ?? [] }).catch((err: unknown): MergeAnswer => ({
          status: "wait",
          reason: errorText(err),
        }));
        if (found.status === "wait") continue;
      }
      // A constant, so the callbacks below see the same answer.
      const next = found;
      const wrote = await withRunLock(async () => {
        const fresh = await unchanged();
        if (!fresh) return false;
        fresh.merge = { ...fresh.merge, status: next.status, reason: next.reason ?? null, at: new Date().toISOString() };
        await writeFile(`${file}.merge.tmp`, JSON.stringify(fresh, null, 2));
        await rename(`${file}.merge.tmp`, file);
        return true;
      });
      if (!wrote && next.status !== "merged") continue;
      const title =
        next.status === "merged" ? `${run.id} merged into ${config.baseBranch}` : next.status === "comments" ? `${run.id} has new review comments` : `${run.id} did not merge`;
      const body =
        next.status === "merged"
          ? `PR #${ship.pr}: the review bot and CI were clean. ${run.title}`
          : next.status === "comments"
            ? `${next.reason}. Tap Fix review comments to send them to the agents.`
            : `${next.reason}. ${run.title}`;
      const subs = await pushStore.update((st) => {
        st.alerts = [
          { id: randomUUID(), runId: run.id, at: new Date().toISOString(), url: `/?run=${run.id}`, kind: next.status === "merged" ? "ready" : "blocked", title, body },
          ...st.alerts,
        ].slice(0, 20);
        return [...st.subs];
      });
      for (const sub of subs) await sendEmptyPush(sub.endpoint).catch(() => {});
    }
  } finally {
    merging = false;
  }
}

if (!demo) {
  const tell = () => listRuns().then((runs) => chats.tellLeads(runs)).catch((err: unknown) => console.error(`chats: ${errorText(err)}`));
  setInterval(tell, ALERT_EVERY_MS).unref();
  engine.recover().catch((err: unknown) => console.error(`chats: ${errorText(err)}`));
  setInterval(() => checkMerges().catch((err: unknown) => console.error(`merge: ${errorText(err)}`)), MERGE_EVERY_MS).unref();
  const tick = () => checkForAlerts().catch((err: unknown) => console.error(`alerts: ${errorText(err)}`));
  setInterval(tick, ALERT_EVERY_MS).unref();
  tick();
  // What runs left behind that died while the server was down (a reboot, a
  // crash). Each run does the same before it starts.
  void sweepLeftovers({ repoRoot, runsDir }).then((lines) => {
    for (const line of lines) console.log(`cleanup: ${line}`);
  });
}

// Made here, so that reading the key later never has to write.
ensurePushKeys().catch((err: unknown) => console.error(`push: ${errorText(err)}`));

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  // PORT=0 (tests) picks a free port; the lead's tools must call that one.
  engine.port = bound;
  console.log(`Agent dashboard on http://127.0.0.1:${bound}`);
  console.log("Pair a browser by opening this link. Anyone with it controls the dashboard:");
  for (const link of pairingLinks(auth.token, bound, config.publicHost)) console.log(`  ${link}`);
});
