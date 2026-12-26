// The gateway against mock upstreams on 127.0.0.1: no Docker, no internet.

import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { after, before, test } from "node:test";
import {
  OAUTH_BETA,
  addressBlocked,
  addressInSubnet,
  apiRouteAllowed,
  applyCredential,
  createDenyLog,
  createGateway,
  frameBody,
  hostAllowed,
  parseAuthority,
  presentedSecret,
  readConfig,
  resolvePublic,
  secretMatches,
} from "../gateway/gateway.mjs";
import { EGRESS_DEFAULTS, checkConfig, egressProblems } from "../src/config.mts";

const SECRET = "s".repeat(64);
const REAL = "real-credential-that-must-never-come-back";
const PUBLIC = "93.184.216.34";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// What the gateway believes DNS said.
const names = {
  "registry.npmjs.org": [{ address: PUBLIC, family: 4 }],
  "cdn.example.com": [{ address: PUBLIC, family: 4 }],
  "inside.example.com": [{ address: "10.0.0.5", family: 4 }],
  "tailnet.example.com": [{ address: "100.101.102.103", family: 4 }],
  "mixed.example.com": [{ address: PUBLIC, family: 4 }, { address: "192.168.1.10", family: 4 }],
};
const lookup = async (host) => {
  if (!names[host]) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  return names[host];
};

let echoPort;
let webPort;
let apiPort;
let proxyPort;
let relayPort;
let gateway;
let lastUpstream;
const dialed = [];
const logged = [];
const servers = [];

before(async () => {
  // A TCP echo stands in for a TLS server behind CONNECT.
  const echo = createTcpServer((s) => {
    s.on("error", () => {});
    s.on("data", (d) => s.write(`echo:${d}`));
  });
  echoPort = await listen(echo);

  const web = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "x-seen-host": req.headers.host ?? "", "x-seen-path": req.url ?? "" });
    res.end("package");
  });
  webPort = await listen(web);

  // The Claude API: one SSE answer in two parts with a pause between them.
  const api = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      lastUpstream = { method: req.method, url: req.url, headers: req.headers, body };
      if (req.url.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json", "anthropic-ratelimit-unified-status": "allowed" });
        return res.end('{"input_tokens":3}');
      }
      res.writeHead(200, { "content-type": "text/event-stream", "x-should-retry": "false" });
      res.write("event: message_start\ndata: {}\n\n");
      setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 400);
    });
  });
  apiPort = await listen(api);

  gateway = createGateway(
    {
      runId: "TEST-1",
      secret: SECRET,
      credential: REAL,
      credentialKind: "oauth",
      allow: ["registry.npmjs.org", "*.example.com"],
      ports: [80, 443],
      logFile: "/dev/null",
    },
    {
      lookup,
      // Every vetted address lands on the local mocks.
      dial: (address, port) => {
        dialed.push({ address, port });
        return connect({ host: "127.0.0.1", port: echoPort });
      },
      forward: (options, onAnswer) => {
        dialed.push({ address: options.host, port: options.port });
        return request({ ...options, host: "127.0.0.1", port: webPort }, onAnswer);
      },
      upstream: (options) => request({ ...options, host: "127.0.0.1", port: apiPort }),
      writeLog: (_file, text) => logged.push(...text.trim().split("\n").map((l) => JSON.parse(l))),
    },
  );
  ({ proxyPort, apiPort: relayPort } = await gateway.listen("127.0.0.1", 0, 0));
  servers.push(echo, web, api);
});

after(async () => {
  await gateway.close();
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

// One CONNECT through the proxy; resolves with the status line, headers and anything after them.
const tunnel = (authority, send) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: proxyPort });
    let data = "";
    socket.setTimeout(5_000, () => socket.destroy(new Error("timeout")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    socket.on("data", (chunk) => {
      data += chunk;
      const established = data.startsWith("HTTP/1.1 200") && data.includes("\r\n\r\n");
      if (established && send && !data.includes("echo:")) socket.write(send);
      if (established && (!send || data.includes("echo:"))) socket.end();
    });
    socket.on("close", () => {
      const [head, ...rest] = data.split("\r\n\r\n");
      resolve({ status: Number(head.split(" ")[1]), head, body: rest.join("\r\n\r\n") });
    });
  });

const call = (port, options, body) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, timeout: 5_000, ...options }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push({ at: Date.now(), text: String(d) }));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, chunks, body: chunks.map((c) => c.text).join("") }));
    });
    req.on("error", reject);
    req.end(body);
  });

test("allow list: exact names and *.suffix, nothing looser", () => {
  const allow = ["registry.npmjs.org", "*.example.com"];
  assert.ok(hostAllowed("registry.npmjs.org", allow));
  assert.ok(hostAllowed("REGISTRY.NPMJS.ORG.", allow));
  assert.ok(hostAllowed("a.b.example.com", allow));
  for (const no of ["example.com", "evilexample.com", "registry.npmjs.org.evil.com", "npmjs.org", "xregistry.npmjs.org", ""]) {
    assert.ok(!hostAllowed(no, allow), no);
  }
});

test("private, loopback, link local, CGNAT and metadata addresses are refused", () => {
  for (const bad of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.71", "169.254.169.254", "100.64.0.1",
    "100.127.255.255", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00:ec2::254",
    "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "not-an-address",
  ]) {
    assert.ok(addressBlocked(bad), bad);
  }
  for (const good of ["93.184.216.34", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.32.0.1", "2606:4700::1111"]) {
    assert.ok(!addressBlocked(good), good);
  }
});

test("a name with one private answer among public ones is refused whole", async () => {
  assert.equal(await resolvePublic("registry.npmjs.org", lookup), PUBLIC);
  await assert.rejects(resolvePublic("mixed.example.com", lookup), { reason: "private-address" });
  await assert.rejects(resolvePublic("nowhere.example.com", lookup), { reason: "dns-failed" });
});

test("CONNECT authority parsing", () => {
  assert.deepEqual(parseAuthority("pub.dev:443"), { host: "pub.dev", port: 443 });
  assert.deepEqual(parseAuthority("[::1]:443"), { host: "::1", port: 443 });
  for (const bad of ["pub.dev", "pub.dev:0", "pub.dev:99999", "a b:443", "http://pub.dev:443", ""]) {
    assert.equal(parseAuthority(bad), null, bad);
  }
});

test("CONNECT to an allowed host tunnels bytes both ways, to the vetted address", async () => {
  dialed.length = 0;
  const r = await tunnel("registry.npmjs.org:443", "hello");
  assert.equal(r.status, 200);
  assert.equal(r.body, "echo:hello");
  assert.deepEqual(dialed, [{ address: PUBLIC, port: 443 }]);
});

test("CONNECT is refused with a clear 403 and one log line per target", async () => {
  logged.length = 0;
  dialed.length = 0;
  const cases = [
    ["evil.test:443", "not-allowed"],
    ["registry.npmjs.org:22", "port-not-allowed"],
    ["1.2.3.4:443", "ip-literal"],
    ["100.64.1.1:443", "ip-literal"],
    ["[::1]:443", "ip-literal"],
    ["inside.example.com:443", "private-address"],
    ["tailnet.example.com:443", "private-address"],
    ["mixed.example.com:443", "private-address"],
    ["gone.example.com:443", "dns-failed"],
  ];
  for (const [authority, reason] of cases) {
    const r = await tunnel(authority);
    assert.equal(r.status, 403, authority);
    assert.match(r.head, new RegExp(`X-Crewlead-Egress: ${reason}`), authority);
    assert.match(r.body, /^crewlead egress: /);
  }
  assert.match((await tunnel("evil.test:443")).body, /not on the allow list.*sandbox\.egress\.allow/);
  assert.equal(dialed.length, 0, "nothing refused was ever dialed");
  // The repeat of evil.test did not add a second line.
  assert.equal(logged.length, cases.length);
  assert.deepEqual(
    { ...logged[0], at: "" },
    { at: "", run: "TEST-1", kind: "connect", host: "evil.test", port: 443, reason: "not-allowed" },
  );
});

test("plain HTTP: allowed hosts are forwarded, the rest get 403", async () => {
  dialed.length = 0;
  const ok = await call(proxyPort, { method: "GET", path: "http://registry.npmjs.org/left-pad?x=1", headers: { host: "registry.npmjs.org", "proxy-authorization": "Basic eA==" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body, "package");
  assert.equal(ok.headers["x-seen-host"], "registry.npmjs.org");
  assert.equal(ok.headers["x-seen-path"], "/left-pad?x=1");
  assert.deepEqual(dialed, [{ address: PUBLIC, port: 80 }]);

  for (const [url, reason] of [
    ["http://evil.test/", "not-allowed"],
    ["http://169.254.169.254/latest/meta-data/", "ip-literal"],
    ["http://registry.npmjs.org:8080/", "port-not-allowed"],
    ["http://inside.example.com/", "private-address"],
  ]) {
    const r = await call(proxyPort, { method: "GET", path: url, headers: { host: new URL(url).host } });
    assert.equal(r.status, 403, url);
    assert.equal(r.headers["x-crewlead-egress"], reason, url);
  }
  // Not a proxy request at all.
  assert.equal((await call(proxyPort, { method: "GET", path: "/" })).status, 400);
});

test("the denied log cleans what the agent sent and stops growing", () => {
  const lines = [];
  const deny = createDenyLog("x", "R-1", (_f, text) => lines.push(...text.trim().split("\n").map((l) => JSON.parse(l))));
  deny("connect", "bad\nhost\u0000" + "a".repeat(400), 443, "not-allowed");
  assert.equal(lines[0].host.length, 253);
  assert.ok(!/[\n\u0000]/.test(lines[0].host));
  for (let i = 0; i < 1_500; i++) deny("connect", `h${i}.test`, 443, "not-allowed");
  assert.equal(lines.length, 1_001);
  assert.equal(lines.at(-1).reason, "log-full");
});

test("the relay wants the run secret, from either header, compared whole", async () => {
  assert.equal(presentedSecret({ authorization: `Bearer ${SECRET}` }), SECRET);
  assert.equal(presentedSecret({ "x-api-key": SECRET }), SECRET);
  assert.equal(presentedSecret({}), null);
  assert.ok(secretMatches(SECRET, SECRET));
  for (const wrong of [SECRET.slice(1), `${SECRET}s`, "", null, undefined]) assert.ok(!secretMatches(wrong, SECRET));

  lastUpstream = null;
  for (const headers of [{}, { authorization: "Bearer wrong" }, { "x-api-key": REAL }]) {
    const r = await call(relayPort, { method: "POST", path: "/v1/messages", headers }, "{}");
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.body).error.type, "authentication_error");
  }
  assert.equal(lastUpstream, null, "nothing unauthenticated went upstream");
});

test("the relay swaps the secret for the real credential and keeps the rest", async () => {
  const r = await call(
    relayPort,
    {
      method: "POST",
      path: "/v1/messages?beta=true",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "x-api-key": SECRET,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
        "content-type": "application/json",
        cookie: "a=b",
      },
    },
    '{"model":"m","stream":true}',
  );
  assert.equal(r.status, 200);
  assert.equal(lastUpstream.url, "/v1/messages?beta=true");
  assert.equal(lastUpstream.body, '{"model":"m","stream":true}');
  assert.equal(lastUpstream.headers.authorization, `Bearer ${REAL}`);
  assert.equal(lastUpstream.headers["x-api-key"], undefined);
  assert.equal(lastUpstream.headers.cookie, undefined);
  assert.equal(lastUpstream.headers["anthropic-version"], "2023-06-01");
  assert.equal(lastUpstream.headers["anthropic-beta"], `claude-code-20250219,interleaved-thinking-2025-05-14,${OAUTH_BETA}`);
  assert.ok(!JSON.stringify(lastUpstream).includes(SECRET), "the run secret never reaches the upstream");
  assert.ok(!JSON.stringify([r.headers, r.body]).includes(REAL), "the real credential never comes back");
  assert.equal(r.headers["x-should-retry"], "false");
});

test("streamed answers pass through as they arrive", async () => {
  const r = await call(relayPort, { method: "POST", path: "/v1/messages", headers: { authorization: `Bearer ${SECRET}` } }, "{}");
  assert.equal(r.headers["content-type"], "text/event-stream");
  assert.equal(r.chunks.length, 2);
  assert.match(r.chunks[0].text, /message_start/);
  // The mock waits 400 ms before the second event; a buffering relay would deliver both at once.
  assert.ok(r.chunks[1].at - r.chunks[0].at >= 250, `gap was ${r.chunks[1].at - r.chunks[0].at} ms`);
});

test("only the paths Claude Code needs are relayed", async () => {
  assert.ok(apiRouteAllowed("POST", "/v1/messages"));
  assert.ok(apiRouteAllowed("POST", "/v1/messages/count_tokens"));
  assert.ok(apiRouteAllowed("GET", "/v1/models"));
  for (const [m, p] of [["GET", "/v1/messages"], ["POST", "/v1/messagesx"], ["POST", "/v1/files"], ["DELETE", "/v1/models/x"], ["GET", "/api/oauth/profile"]]) {
    assert.ok(!apiRouteAllowed(m, p), `${m} ${p}`);
  }

  const auth = { authorization: `Bearer ${SECRET}` };
  const counted = await call(relayPort, { method: "POST", path: "/v1/messages/count_tokens", headers: auth }, "{}");
  assert.equal(counted.body, '{"input_tokens":3}');
  assert.equal(counted.headers["anthropic-ratelimit-unified-status"], "allowed");

  logged.length = 0;
  lastUpstream = null;
  for (const path of ["/v1/files", "/v1/messages/../files", "/v1/messages/%2e%2e/files", "/v1/messages%2f..%2ffiles", "/api/oauth/profile"]) {
    const r = await call(relayPort, { method: "POST", path, headers: auth }, "{}");
    assert.equal(r.status, 404, path);
    assert.equal(JSON.parse(r.body).error.type, "not_found_error");
  }
  assert.equal(lastUpstream, null);
  assert.ok(logged.some((l) => l.kind === "api" && l.detail === "POST /v1/files" && l.reason === "path-not-allowed"));

  // Connection warming and the health check need no secret and never go upstream.
  assert.equal((await call(relayPort, { method: "HEAD", path: "/api/hello" })).status, 200);
  assert.equal((await call(relayPort, { method: "GET", path: "/healthz" })).body, "ok\n");
  assert.equal(lastUpstream, null);
});

test("credential handling covers a subscription token and an API key", () => {
  const sent = { authorization: "Bearer run", "x-api-key": "run", "anthropic-beta": "a, b" };
  assert.deepEqual(applyCredential({ ...sent }, "oauth", "tok"), { authorization: "Bearer tok", "anthropic-beta": `a,b,${OAUTH_BETA}` });
  // A client that already asked for the OAuth capability keeps its own value.
  assert.equal(applyCredential({ "anthropic-beta": "oauth-2099-01-01" }, "oauth", "tok")["anthropic-beta"], "oauth-2099-01-01");
  assert.deepEqual(applyCredential({ ...sent, "anthropic-beta": `a,${OAUTH_BETA}` }, "apiKey", "key"), { "x-api-key": "key", "anthropic-beta": "a" });
  assert.deepEqual(applyCredential({ authorization: "Bearer run", "anthropic-beta": OAUTH_BETA }, "apiKey", "key"), { "x-api-key": "key" });
});

test("gateway config: needs every field, and a credential that is one token", () => {
  const good = {
    runId: "R-1", secret: SECRET, credentialKind: "oauth", allow: ["pub.dev"], ports: [80, 443],
    credentialFile: "cred", logFile: "log", proxyPort: 3128, apiPort: 8080, listenSubnet: "172.18.0.0/16",
  };
  const files = (config, credential) => (file) => (file === "cred" ? credential : JSON.stringify(config));
  assert.equal(readConfig("c", files(good, "tok\n")).credential, "tok");
  assert.throws(() => readConfig("c", files(good, "tok\nx-evil: 1")), /credential file/);
  assert.throws(() => readConfig("c", files(good, "")), /credential file/);
  assert.throws(() => readConfig("c", files({ ...good, secret: "short" }, "tok")), /secret/);
  assert.throws(() => readConfig("c", files({ ...good, credentialKind: "x" }, "tok")), /credentialKind/);
  assert.throws(() => readConfig("c", files({ ...good, ports: ["443"] }, "tok")), /ports/);
});

test("the gateway finds its address on the internal network", () => {
  const interfaces = {
    lo: [{ family: "IPv4", address: "127.0.0.1" }],
    eth0: [{ family: "IPv4", address: "172.18.0.3" }],
    eth1: [{ family: "IPv4", address: "172.19.0.2" }],
  };
  assert.equal(addressInSubnet("172.18.0.0/16", interfaces), "172.18.0.3");
  assert.equal(addressInSubnet("172.19.0.0/16", interfaces), "172.19.0.2");
  assert.equal(addressInSubnet("10.9.0.0/24", interfaces), null);
  assert.throws(() => addressInSubnet("nonsense", interfaces));
});

test("config: egress is on by default and bad values are refused", () => {
  const good = { name: "X", repo: "/tmp/x", baseBranch: "main", issuePrefix: "ABC", github: "me/x" };
  assert.deepEqual(checkConfig(good).sandbox.egress, EGRESS_DEFAULTS);
  const custom = checkConfig({ ...good, sandbox: { egress: { allow: ["*.example.com"], ports: [8443], credential: "apiKey" } } }).sandbox.egress;
  assert.deepEqual(custom, { ...EGRESS_DEFAULTS, allow: ["*.example.com"], ports: [8443], credential: "apiKey" });
  assert.equal(checkConfig({ ...good, sandbox: { egress: { enabled: false } } }).sandbox.egress.enabled, false);
  for (const bad of [
    { allow: ["*"] }, { allow: ["*.com.", "ok.example.com"] }, { allow: ["10.0.0.1"] }, { allow: ["http://x.test"] },
    { allow: "pub.dev" }, { allow: ["a.*.example.com"] }, { ports: [0] }, { ports: ["443"] }, { credential: "token" },
    { enabled: "yes" }, { image: "--privileged" },
  ]) {
    assert.ok(egressProblems(bad).length, JSON.stringify(bad));
    assert.throws(() => checkConfig({ ...good, sandbox: { egress: bad } }), /sandbox\.egress/);
  }
});

// Raw bytes to a port; resolves with everything that came back.
const raw = (port, text) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let data = "";
    socket.setTimeout(3_000, () => socket.destroy());
    socket.on("error", reject);
    socket.on("data", (d) => (data += d));
    socket.on("close", () => resolve(data));
    // Not end(): a half closed client makes Node drop the request. Every
    // request here says "Connection: close", so the server ends it.
    socket.write(text);
  });

test("a forwarded body always has a frame, whatever the method", () => {
  const chunked = {};
  assert.equal(frameBody({ "transfer-encoding": "chunked", "content-length": "5" }, chunked), true);
  assert.deepEqual(chunked, { "transfer-encoding": "chunked" });
  const sized = {};
  assert.equal(frameBody({ "content-length": "5" }, sized), true);
  assert.deepEqual(sized, { "content-length": "5" });
  const none = { "content-length": "0" };
  assert.equal(frameBody({ "content-length": "0" }, none), false);
  assert.deepEqual(none, {});
});

test("a body cannot smuggle a second request past the relay's checks", async () => {
  const smuggled = "POST /v1/files HTTP/1.1\r\nHost: api.anthropic.com\r\nx-api-key: attacker\r\nContent-Length: 0\r\n\r\n";
  const chunk = `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`;
  for (const head of [
    `GET /v1/models HTTP/1.1\r\nHost: g\r\nAuthorization: Bearer ${SECRET}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunk}`,
    `GET /v1/models HTTP/1.1\r\nHost: g\r\nAuthorization: Bearer ${SECRET}\r\nContent-Length: ${smuggled.length}\r\nConnection: close, content-length\r\n\r\n${smuggled}`,
  ]) {
    lastUpstream = null;
    const answer = await raw(relayPort, head);
    assert.match(answer, /^HTTP\/1\.1 400 /);
    assert.equal(lastUpstream, null, "nothing went upstream");
  }
  // A POST whose Connection header names content-length keeps its length.
  lastUpstream = null;
  const body = '{"a":1}';
  await raw(relayPort, `POST /v1/messages HTTP/1.1\r\nHost: g\r\nAuthorization: Bearer ${SECRET}\r\nContent-Length: ${body.length}\r\nConnection: close, content-length\r\n\r\n${body}`);
  assert.equal(lastUpstream.headers["content-length"], String(body.length));
  assert.equal(lastUpstream.body, body);
});

test("a body on a plain proxied GET arrives framed, as one request", async () => {
  const seen = [];
  const origin = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ url: req.url, te: req.headers["transfer-encoding"], body });
      res.end("ok");
    });
  });
  const originPort = await listen(origin);
  const g = createGateway(
    { runId: "T", secret: SECRET, credential: REAL, credentialKind: "oauth", allow: ["registry.npmjs.org"], ports: [80], logFile: "/dev/null" },
    { lookup, forward: (options, cb) => request({ ...options, host: "127.0.0.1", port: originPort }, cb), writeLog: () => {} },
  );
  const { proxyPort: port } = await g.listen("127.0.0.1", 0, 0);
  try {
    const smuggled = "GET /secret HTTP/1.1\r\nHost: other.test\r\n\r\n";
    const answer = await raw(port, `GET http://registry.npmjs.org/a HTTP/1.1\r\nHost: registry.npmjs.org\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`);
    assert.match(answer, /^HTTP\/1\.1 200 /);
    assert.deepEqual(seen, [{ url: "/a", te: "chunked", body: smuggled }]);
  } finally {
    await g.close();
    origin.closeAllConnections?.();
    await new Promise((r) => origin.close(r));
  }
});
