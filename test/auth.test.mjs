import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { COOKIE_NAME, failureBudget, hostAllowed, isHttps, isProxied, OwnerAuth, rateLimiter, resetOwner, sameOrigin, SECRET_FILE, SESSIONS_FILE } from "../src/server/auth.mjs";
import { VapidKeys } from "../src/server/push.mjs";

const toolDir = path.resolve(import.meta.dirname, "..");
const req = (headers = {}) => ({ headers });
const cookieOf = (value) => `${COOKIE_NAME}=${value}`;

// ---------- auth.mjs on its own ----------

test("the owner secret is made once, readable by the owner only, and reused", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-auth-"));
  const first = new OwnerAuth({ dir });
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await stat(path.join(dir, SECRET_FILE))).mode & 0o777, 0o600);
  assert.equal(new OwnerAuth({ dir }).token, first.token);
});

test("a session cookie is not the secret, survives a restart and can be revoked", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-auth-"));
  const auth = new OwnerAuth({ dir });
  const value = auth.openSession(auth.token);
  assert.ok(!value.includes(auth.token));
  assert.ok(auth.hasSession(req({ cookie: `other=1; ${cookieOf(value)}` })));
  assert.equal((await stat(path.join(dir, SESSIONS_FILE))).mode & 0o777, 0o600);
  // The file holds a hash, never something a browser could send.
  assert.ok(!(await readFile(path.join(dir, SESSIONS_FILE), "utf8")).includes(value.split(".")[0]));
  assert.ok(new OwnerAuth({ dir }).hasSession(req({ cookie: cookieOf(value) })));

  const fresh = resetOwner(dir);
  assert.notEqual(fresh.token, auth.token);
  assert.ok(!fresh.hasSession(req({ cookie: cookieOf(value) })));
});

test("a server that is running notices a reset", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-auth-"));
  let clock = 1_000_000;
  const auth = new OwnerAuth({ dir, now: () => clock });
  const value = auth.openSession(auth.token);
  resetOwner(dir);
  clock += 5000;
  assert.ok(!auth.hasSession(req({ cookie: cookieOf(value) })));
});

test("pairing with the old token right after a reset opens nothing and brings nothing back", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-auth-"));
  // The clock never moves: everything below is inside the server's two second reload pause.
  const at = Date.now();
  const auth = new OwnerAuth({ dir, now: () => at });
  const oldToken = auth.token;
  const oldCookie = auth.openSession(oldToken);
  assert.ok(auth.hasSession(req({ cookie: cookieOf(oldCookie) })));

  const fresh = resetOwner(dir);
  assert.equal(auth.openSession(oldToken), null);
  assert.equal(auth.openSession("not a token"), null);
  assert.ok(!auth.hasSession(req({ cookie: cookieOf(oldCookie) })));
  assert.ok(!auth.checkToken(oldToken));
  // The sessions of the old secret were not written back.
  assert.equal(await readFile(path.join(dir, SESSIONS_FILE), "utf8").catch(() => "none"), "none");
  assert.equal((await readFile(path.join(dir, SECRET_FILE), "utf8")).trim(), fresh.token);

  const paired = auth.openSession(fresh.token);
  assert.ok(auth.hasSession(req({ cookie: cookieOf(paired) })));
  assert.ok(new OwnerAuth({ dir }).hasSession(req({ cookie: cookieOf(paired) })));
});

test("a reset that lands while a session is being opened wins", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-auth-"));
  let resetNow = false;
  let fresh = null;
  // The clock is read between the token check and the write, which is
  // exactly where a reset could slip in.
  const auth = new OwnerAuth({
    dir,
    now: () => {
      if (resetNow) {
        resetNow = false;
        fresh = resetOwner(dir);
      }
      return 1_000_000;
    },
  });
  const oldToken = auth.token;
  const oldCookie = auth.openSession(oldToken);
  auth.hasSession(req({}));
  resetNow = true;
  assert.equal(auth.openSession(oldToken), null);
  assert.ok(fresh && fresh.token !== oldToken);
  assert.equal(auth.token, fresh.token);
  assert.ok(!auth.hasSession(req({ cookie: cookieOf(oldCookie) })));
  assert.equal(await readFile(path.join(dir, SESSIONS_FILE), "utf8").catch(() => "none"), "none");
});

test("failed pairings have a budget, and it never refuses anyone", () => {
  let clock = 0;
  const budget = failureBudget({ max: 3, windowMs: 60_000, now: () => clock });
  assert.deepEqual([budget.fail(), budget.fail(), budget.fail()], ["ok", "ok", "ok"]);
  // One line says that logging stopped; after that nothing is written.
  assert.deepEqual([budget.fail(), budget.fail(), budget.fail()], ["first_over", "over", "over"]);
  clock += 60_000;
  assert.equal(budget.fail(), "ok");
});

test("forged, altered and expired cookies are refused", () => {
  let clock = 1_000_000;
  const auth = new OwnerAuth({ dir: null, now: () => clock });
  const value = auth.openSession(auth.token);
  const [sid, sig] = value.split(".");
  const other = ((o) => o.openSession(o.token))(new OwnerAuth({ dir: null }));
  for (const bad of ["", "x", sid, `${sid}.`, `${sid}.${"A".repeat(43)}`, `${"A".repeat(32)}.${sig}`, other, auth.token]) {
    assert.ok(!auth.hasSession(req({ cookie: cookieOf(bad) })), bad);
  }
  assert.ok(!auth.hasSession(req({})));
  assert.ok(auth.hasSession(req({ cookie: cookieOf(value) })));
  clock += 181 * 24 * 60 * 60 * 1000;
  assert.ok(!auth.hasSession(req({ cookie: cookieOf(value) })));
});

test("the pairing token is checked whole", () => {
  const auth = new OwnerAuth({ dir: null });
  assert.ok(auth.checkToken(auth.token));
  for (const bad of [undefined, null, "", auth.token.slice(0, -1), `${auth.token}A`, `${auth.token.slice(0, -1)}!`, ["a"]]) {
    assert.ok(!auth.checkToken(bad));
  }
});

test("who is asking: the cookie first, then the login", () => {
  const auth = new OwnerAuth({ dir: null, allowedLogins: ["Owner@Example.com"] });
  const cookie = cookieOf(auth.openSession(auth.token));
  assert.deepEqual(auth.who(req({ cookie })), { ok: true, actor: "local" });
  assert.deepEqual(auth.who(req({ cookie, "tailscale-user-login": "owner@example.com" })), { ok: true, actor: "owner@example.com" });
  assert.equal(auth.who(req({ host: "127.0.0.1:4600" })).status, 401);
  assert.equal(auth.who(req({ "tailscale-user-login": "owner@example.com" })).status, 401);
  assert.equal(auth.who(req({ cookie, "tailscale-user-login": "guest@example.com" })).error, "login_not_allowed");
  assert.equal(auth.who(req({ cookie, "x-forwarded-for": "100.64.0.9" })).error, "login_missing");
  assert.equal(auth.who(req({ cookie, forwarded: "for=100.64.0.9" })).error, "login_missing");

  // Without an allow list a login header still opens nothing by itself.
  const open = new OwnerAuth({ dir: null });
  const openCookie = cookieOf(open.openSession(open.token));
  assert.equal(open.who(req({ cookie: openCookie, "tailscale-user-login": "owner@example.com" })).status, 403);
  assert.ok(open.who(req({ cookie: openCookie, "x-forwarded-for": "100.64.0.9" })).ok);
});

test("cookie flags", () => {
  const auth = new OwnerAuth({ dir: null });
  const plain = auth.cookieHeader("v", { secure: false });
  assert.match(plain, /^crewlead_session=v; Max-Age=\d{7,}; Path=\/; HttpOnly; SameSite=Strict$/);
  assert.match(auth.cookieHeader("v", { secure: true }), /; Secure$/);
});

test("a report ticket opens one report for a while", () => {
  let clock = Date.UTC(2026, 0, 1, 5, 59);
  const auth = new OwnerAuth({ dir: null, now: () => clock });
  const ticket = auth.reportTicket("DEMO-12");
  assert.ok(auth.checkReportTicket("DEMO-12", ticket));
  assert.ok(!auth.checkReportTicket("DEMO-13", ticket));
  assert.ok(!auth.checkReportTicket("DEMO-12", `${ticket}x`));
  assert.ok(!auth.checkReportTicket("DEMO-12", ""));
  // The same address for every poll inside one window.
  clock += 30_000;
  assert.equal(auth.reportTicket("DEMO-12"), ticket);
  clock += 13 * 60 * 60 * 1000;
  assert.ok(!auth.checkReportTicket("DEMO-12", ticket));
  // A ticket is never a session.
  assert.ok(!auth.hasSession(req({ cookie: cookieOf(ticket) })));
});

test("hosts, origins and proxies", () => {
  for (const ok of ["127.0.0.1:4600", "localhost", "my-pc.example.ts.net"]) assert.ok(hostAllowed(ok), ok);
  for (const bad of [undefined, "", "example.com", "ts.net.example.com", "10.0.2.2:4600"]) assert.ok(!hostAllowed(bad), String(bad));
  assert.ok(hostAllowed("My-PC.example.ts.net", "my-pc.example.ts.net"));
  assert.ok(hostAllowed("127.0.0.1:4600", "my-pc.example.ts.net"));
  assert.ok(!hostAllowed("other.example.ts.net", "my-pc.example.ts.net"));

  assert.ok(sameOrigin(req({ host: "127.0.0.1:4600", origin: "http://127.0.0.1:4600" })));
  for (const origin of [undefined, "null", "http://example.com", "http://127.0.0.1:4601"]) {
    assert.ok(!sameOrigin(req({ host: "127.0.0.1:4600", origin })), String(origin));
  }

  assert.ok(!isProxied(req({})));
  for (const name of ["x-forwarded-for", "forwarded", "x-forwarded-host", "x-forwarded-proto"]) assert.ok(isProxied(req({ [name]: "x" })), name);
  assert.ok(isHttps(req({ "x-forwarded-proto": "https" })));
  assert.ok(isHttps(req({ forwarded: "for=1.2.3.4;proto=https" })));
  assert.ok(!isHttps(req({ "x-forwarded-proto": "http" })));
  assert.ok(!isHttps(req({})));
});

test("the rate limit counts per key and opens again after the window", () => {
  let clock = 0;
  const limit = rateLimiter(() => clock);
  assert.equal(limit("a", 2, 60_000), 0);
  assert.equal(limit("a", 2, 60_000), 0);
  assert.equal(limit("a", 2, 60_000), 60);
  assert.equal(limit("b", 2, 60_000), 0);
  clock = 60_000;
  assert.equal(limit("a", 2, 60_000), 0);
});

test("reading the push key never makes one", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "crewlead-push-"));
  const file = path.join(dir, "vapid.json");
  const keys = new VapidKeys(file);
  assert.equal(await keys.read(), null);
  assert.deepEqual(await readdir(dir), []);
  const made = await keys.ensure();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await new VapidKeys(file).read()).publicKey, made.publicKey);
});

// ---------- the server itself, on sample data ----------

const LOGIN = "owner@example.com";
let child;
let port;
let token;
let cookie;

function call(pathname, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("error", reject);
    r.end(body);
  });
}

const origin = () => ({ origin: `http://127.0.0.1:${port}` });
const json = { "content-type": "application/json" };

before(async () => {
  child = spawn(process.execPath, [path.join(toolDir, "src", "server", "server.mjs")], {
    env: { ...process.env, CREWLEAD_DEMO: "1", PORT: "0", ALLOWED_LOGINS: LOGIN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The server did not start.\n${out}\n${err}`)), 15_000);
    child.on("exit", (code) => reject(new Error(`The server stopped with ${code}.\n${out}\n${err}`)));
    child.stdout.on("data", (d) => {
      out += d;
      const m = /http:\/\/127\.0\.0\.1:(\d+)\/pair\?token=([A-Za-z0-9_-]{43})/.exec(out);
      if (!m) return;
      clearTimeout(timer);
      port = Number(m[1]);
      token = m[2];
      resolve();
    });
  });
  const paired = await call(`/pair?token=${token}`);
  cookie = paired.headers["set-cookie"][0].split(";")[0];
});

after(() => child?.kill());

const WAS_OPEN = [
  "/api/runs",
  "/api/runs/DEMO-12/events",
  "/api/runs/DEMO-12/logs/implementer",
  "/api/runs/DEMO-12/live.png",
  "/reports/DEMO-12/index.html",
  "/reports/DEMO-12/",
  "/api/linear/issues",
  "/api/settings",
  "/api/push/key",
  "/api/push/latest",
  "/api/capabilities",
];
const ALWAYS_CLOSED = ["/api/chats", "/api/workflows", "/api/runners", "/api/runs/DEMO-12/changes"];

test("without a session every data route answers 401 as JSON", async () => {
  for (const route of [...WAS_OPEN, ...ALWAYS_CLOSED]) {
    const res = await call(route);
    assert.equal(res.status, 401, route);
    assert.equal(JSON.parse(res.text).error, "not_paired", route);
    assert.equal(res.headers.location, undefined, route);
  }
});

test("a local Host or a Tailscale login without a session opens nothing", async () => {
  for (const headers of [{ host: "127.0.0.1" }, { host: "localhost:4600" }, { "tailscale-user-login": LOGIN }, { "tailscale-user-login": LOGIN, "x-forwarded-for": "100.64.0.9" }]) {
    for (const route of WAS_OPEN) assert.equal((await call(route, { headers })).status, 401, `${route} ${JSON.stringify(headers)}`);
    const post = await call("/api/settings", { method: "POST", headers: { ...headers, ...json, ...origin() }, body: '{"maxAgents":2}' });
    assert.equal(post.status, 401);
  }
});

test("the app shell loads unpaired, so the page can say so", async () => {
  for (const route of ["/", "/app.js", "/styles.css", "/sw.js", "/manifest.webmanifest", "/icons/icon-192.png", "/logo.svg"]) {
    assert.equal((await call(route)).status, 200, route);
  }
});

test("a wrong pairing token is refused and sets no cookie", async () => {
  for (const bad of ["", "nope", token.slice(0, -1), `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`]) {
    const res = await call(`/pair?token=${bad}`);
    assert.equal(res.status, 403, bad);
    assert.equal(res.headers["set-cookie"], undefined);
    assert.ok(!res.text.includes(token));
  }
  const pasted = await call("/pair", { method: "POST", headers: { ...json, ...origin() }, body: JSON.stringify({ token: "nope" }) });
  assert.equal(pasted.status, 403);
  assert.equal(pasted.headers["set-cookie"], undefined);
});

test("the right token sets a strict, script proof cookie and drops the token from the address", async () => {
  const res = await call(`/pair?token=${token}`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/");
  const [set] = res.headers["set-cookie"];
  assert.match(set, /^crewlead_session=[A-Za-z0-9_.-]+; Max-Age=\d{7,}; Path=\/; HttpOnly; SameSite=Strict$/);
  assert.ok(!set.includes(token));

  const viaProxy = await call(`/pair?token=${token}`, { headers: { "x-forwarded-proto": "https", "x-forwarded-for": "100.64.0.9", "tailscale-user-login": LOGIN } });
  assert.match(viaProxy.headers["set-cookie"][0], /; SameSite=Strict; Secure$/);

  // A stranger's login cannot pair, even with the token.
  const stranger = await call(`/pair?token=${token}`, { headers: { "tailscale-user-login": "guest@example.com" } });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.headers["set-cookie"], undefined);
});

test("pasting the token pairs too, from this page only", async () => {
  const body = JSON.stringify({ token });
  assert.equal((await call("/pair", { method: "POST", headers: json, body })).status, 403);
  assert.equal((await call("/pair", { method: "POST", headers: { ...json, origin: "http://example.com" }, body })).status, 403);
  const res = await call("/pair", { method: "POST", headers: { ...json, ...origin() }, body });
  assert.equal(res.status, 204);
  const mine = res.headers["set-cookie"][0].split(";")[0];
  assert.equal((await call("/api/runs", { headers: { cookie: mine } })).status, 200);
});

test("a paired browser reads the data", async () => {
  for (const route of ["/api/runs", "/api/settings", "/api/capabilities", "/api/push/latest", "/api/chats", "/api/workflows"]) {
    assert.equal((await call(route, { headers: { cookie } })).status, 200, route);
  }
  assert.equal((await call("/api/runs", { headers: { cookie, "tailscale-user-login": LOGIN, "x-forwarded-for": "100.64.0.9" } })).status, 200);
});

test("a session with a login that is not allowed is refused", async () => {
  const guest = await call("/api/runs", { headers: { cookie, "tailscale-user-login": "guest@example.com" } });
  assert.equal(guest.status, 403);
  assert.equal(JSON.parse(guest.text).error, "login_not_allowed");
  // Through the proxy with no login at all: a shared node, not the owner.
  const nameless = await call("/api/runs", { headers: { cookie, "x-forwarded-for": "100.64.0.9" } });
  assert.equal(nameless.status, 403);
  assert.equal(JSON.parse(nameless.text).error, "login_missing");
});

test("a state change still needs the page's own Origin", async () => {
  const body = '{"maxAgents":1}';
  assert.equal((await call("/api/settings", { method: "POST", headers: { cookie, ...json }, body })).status, 403);
  assert.equal((await call("/api/settings", { method: "POST", headers: { cookie, ...json, origin: "http://example.com" }, body })).status, 403);
  assert.equal((await call("/api/settings", { method: "POST", headers: { cookie, ...json, origin: "null" }, body })).status, 403);
  assert.equal((await call("/api/settings", { method: "POST", headers: { cookie, ...json, ...origin() }, body })).status, 200);
});

test("a foreign Host is turned away before anything else", async () => {
  for (const host of ["example.com", "10.0.2.2:4600"]) {
    assert.equal((await call("/api/runs", { headers: { host, cookie } })).status, 421, host);
    assert.equal((await call("/", { headers: { host } })).status, 421, host);
  }
});

test("every answer carries the security headers", async () => {
  const answers = [await call("/"), await call("/api/runs"), await call("/api/runs", { headers: { cookie } }), await call("/", { headers: { host: "example.com" } }), await call("/pair?token=x")];
  for (const res of answers) {
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.match(res.headers["content-security-policy"], /default-src 'self'/);
    assert.match(res.headers["content-security-policy"], /frame-ancestors 'none'/);
  }
});

test("reading the push key writes no file", async () => {
  // In the demo the key file would land in the demo folder.
  const exists = () => stat(path.join(toolDir, "demo", "vapid.json")).then(() => true, () => false);
  const hadFile = await exists();
  const res = await call("/api/push/key", { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(JSON.parse(res.text).publicKey, /^[A-Za-z0-9_-]{80,}$/);
  assert.equal((await call("/api/push/key")).status, 401);
  assert.equal(await exists(), hadFile);
});

test("a report file needs a ticket made for that report", async () => {
  const moved = await call("/reports/DEMO-12/shot.png", { headers: { cookie } });
  assert.equal(moved.status, 302);
  assert.match(moved.headers.location, /^\/reports\/DEMO-12\/k\/[0-9a-z]+\.[A-Za-z0-9_-]{43}\/shot\.png$/);
  // The ticket passes without a cookie; the demo has no such file.
  const withTicket = await call(moved.headers.location);
  assert.equal(withTicket.status, 404);
  assert.match(withTicket.headers["content-security-policy"], /^sandbox;.*frame-ancestors 'self'/);
  assert.equal(withTicket.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal((await call(moved.headers.location.replace("DEMO-12", "DEMO-13"))).status, 401);
  assert.equal((await call("/reports/DEMO-12/k/nope/index.html")).status, 401);
});

test("a report link opened unpaired lands on the app, not on an error", async () => {
  const res = await call("/reports/DEMO-12/", { headers: { "sec-fetch-dest": "document" } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/?run=DEMO-12&tab=report");
});

test("the lead's tools refuse a proxied request and a missing token", async () => {
  for (const headers of [{}, { "x-forwarded-for": "100.64.0.9" }, { forwarded: "for=100.64.0.9" }, { cookie }]) {
    const res = await call("/mcp/c-000000000000", { method: "POST", headers: { ...json, ...headers }, body: "{}" });
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
});

// Last: it uses up the window of the tracker lookup.
test("the tracker lookup is rate limited", async () => {
  let last;
  for (let i = 0; i < 61; i += 1) last = await call("/api/linear/issues", { headers: { cookie } });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers["retry-after"]) >= 1);
  assert.equal(JSON.parse(last.text).error, "rate_limited");
});
