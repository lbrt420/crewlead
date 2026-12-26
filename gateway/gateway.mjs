#!/usr/bin/env node
// The only way out of a run's sandbox. It runs in its own small container that
// sits on the run's internal Docker network and on one network with internet.
// Two listeners, both on the internal side only:
//   proxy  a forward proxy (CONNECT and plain HTTP) with a host allow list
//   api    a relay to the Claude API that swaps a per run secret for the real
//          credential, so the sandbox never holds a token worth stealing
// Plain Node, no dependencies: the file is mounted read only into a stock image.

import { createHash, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { BlockList, connect as netConnect, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";

export const UPSTREAM_HOST = "api.anthropic.com";
// Subscription tokens are only accepted together with this capability. Claude
// Code sends it itself when it believes it holds a login; the relay adds it
// when the client did not.
export const OAUTH_BETA = "oauth-2025-04-20";

const DNS_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 10_000;
// A package download or a tunnel may pause, but not forever.
const TUNNEL_IDLE_MS = 5 * 60_000;
// Claude Code gives up on a silent stream after 5 minutes; stay above that so
// the client, not the relay, decides when a response is dead.
const API_IDLE_MS = 10 * 60_000;
const HEADERS_TIMEOUT_MS = 30_000;
// The Messages API takes at most 32 MB; anything larger is not a model request.
const API_MAX_BODY = 40 * 1024 * 1024;
const MAX_CONNECTIONS = 256;
const DENY_LOG_MAX_ENTRIES = 1_000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

// ---------------------------------------------------------------------------
// Allow list and address checks
// ---------------------------------------------------------------------------

export const normalizeHost = (host) => String(host).toLowerCase().replace(/\.$/, "");

/** An entry is an exact host, or "*.suffix" for any name under that suffix. */
export function hostAllowed(host, allow) {
  const name = normalizeHost(host);
  return allow.some((entry) => {
    const rule = normalizeHost(entry);
    if (rule.startsWith("*.")) return name.endsWith(rule.slice(1)) && name.length > rule.length - 1;
    return name === rule;
  });
}

// Everything that is not the public internet. An allowed name that resolves
// into one of these is a DNS trick (or a mistake) and is refused.
function nonPublicRanges() {
  const list = new BlockList();
  const v4 = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    // Carrier grade NAT, which is also where Tailscale puts its nodes.
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    // Link local, which holds the cloud metadata address 169.254.169.254.
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  const v6 = [
    ["::", 127],
    // Forms that carry an IPv4 address inside: refused whole, so nothing
    // private can hide in them.
    ["64:ff9b::", 96],
    ["2001::", 32],
    ["2002::", 16],
    ["2001:db8::", 32],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ];
  for (const [net, prefix] of v4) list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of v6) list.addSubnet(net, prefix, "ipv6");
  return list;
}

const NON_PUBLIC = nonPublicRanges();
// Kept apart: a BlockList treats every IPv4 address as its mapped IPv6 form,
// so this range in the list above would refuse all of IPv4.
const MAPPED_V4 = new BlockList();
MAPPED_V4.addSubnet("::ffff:0:0", 96, "ipv6");

export function addressBlocked(address) {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6 && MAPPED_V4.check(address, "ipv6")) return true;
  return NON_PUBLIC.check(address, family === 6 ? "ipv6" : "ipv4");
}

class Denied extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const withTimeout = (promise, ms, onTimeout) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });

/**
 * Resolves a name once and returns an address that was checked. Callers
 * connect to that address, never to the name again, so a second DNS answer
 * cannot differ from the one that was checked.
 */
export async function resolvePublic(host, lookup = dnsLookup) {
  let found;
  try {
    found = await withTimeout(
      lookup(host, { all: true }),
      DNS_TIMEOUT_MS,
      () => new Denied("dns-failed", `could not resolve ${host} in time`),
    );
  } catch (err) {
    if (err instanceof Denied) throw err;
    throw new Denied("dns-failed", `could not resolve ${host}`);
  }
  const addresses = (Array.isArray(found) ? found : [found]).filter((a) => a && typeof a.address === "string");
  if (!addresses.length) throw new Denied("dns-failed", `could not resolve ${host}`);
  // One private answer among public ones is enough to refuse the name.
  if (addresses.some((a) => addressBlocked(a.address))) {
    throw new Denied("private-address", `${host} resolves to a private or local address`);
  }
  // Docker networks have no IPv6 route by default.
  return (addresses.find((a) => isIP(a.address) === 4) ?? addresses[0]).address;
}

// ---------------------------------------------------------------------------
// The denied log
// ---------------------------------------------------------------------------

const printable = (value, max = 253) => String(value ?? "").slice(0, max).replace(/[^\x21-\x7e]/g, "?");

/**
 * One JSON line per distinct target the sandbox was refused. The names come
 * from the agent, so they are cut and cleaned, and the file cannot grow past a
 * fixed number of lines.
 */
export function createDenyLog(file, runId, write = appendFileSync) {
  const seen = new Set();
  let full = false;
  return function deny(kind, host, port, reason, detail) {
    const entry = { kind, host: printable(host), port: Number(port) || 0, reason };
    if (detail) entry.detail = String(detail).slice(0, 200).replace(/[^\x20-\x7e]/g, "?");
    const key = `${entry.kind}|${entry.host}|${entry.port}|${entry.reason}|${entry.detail ?? ""}`;
    if (full || seen.has(key)) return;
    seen.add(key);
    full = seen.size >= DENY_LOG_MAX_ENTRIES;
    const lines = [{ at: new Date().toISOString(), run: runId, ...entry }];
    if (full) lines.push({ at: lines[0].at, run: runId, kind: "log", host: "", port: 0, reason: "log-full" });
    try {
      write(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    } catch (err) {
      // A full disk must not take the proxy down with it.
      console.error(`gateway: could not write the denied log: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

// ---------------------------------------------------------------------------
// CREDENTIAL HANDLING
// The one place that knows what the real credential looks like on the wire.
//   "oauth"   a Claude subscription token (from `claude setup-token`): sent as
//             a bearer token, and only accepted with the OAuth capability.
//   "apiKey"  a Claude Console API key: sent as x-api-key.
// Whatever the sandbox sent in these two headers is the run secret and is
// dropped here, so it never reaches the upstream.
// ---------------------------------------------------------------------------
export function applyCredential(headers, kind, credential) {
  delete headers.authorization;
  delete headers["x-api-key"];
  const betas = String(headers["anthropic-beta"] ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
  if (kind === "apiKey") {
    headers["x-api-key"] = credential;
    // A key and the OAuth capability do not go together.
    const rest = betas.filter((b) => !b.startsWith("oauth-"));
    if (rest.length) headers["anthropic-beta"] = rest.join(",");
    else delete headers["anthropic-beta"];
    return headers;
  }
  headers.authorization = `Bearer ${credential}`;
  if (!betas.some((b) => b.startsWith("oauth-"))) betas.push(OAUTH_BETA);
  headers["anthropic-beta"] = betas.join(",");
  return headers;
}

/** The secret the sandbox presents, from either header Claude Code may use. */
export function presentedSecret(headers) {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(String(headers.authorization ?? ""));
  if (bearer) return bearer[1];
  const key = headers["x-api-key"];
  return typeof key === "string" && key ? key : null;
}

// Hashing first gives equal lengths, which timingSafeEqual needs, and hides
// the length of the real secret.
export function secretMatches(presented, expected) {
  if (typeof presented !== "string" || !presented) return false;
  const digest = (s) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

// What Claude Code calls on a gateway, from the gateway compatibility guide:
// model requests on /v1/messages and below it (count_tokens), and the optional
// model list. Everything else is refused and shows up in the denied log.
export function apiRouteAllowed(method, pathname) {
  if (method === "POST") return pathname === "/v1/messages" || pathname.startsWith("/v1/messages/");
  if (method === "GET") return pathname === "/v1/models" || pathname.startsWith("/v1/models/");
  return false;
}

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

function forwardableHeaders(headers) {
  const named = String(headers.connection ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    // The Connection header may name extra headers to drop, but never the
    // length: without it the body would go out with no framing at all.
    if (value === undefined || HOP_BY_HOP.has(name) || (named.includes(name) && name !== "content-length")) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Says how the body of a forwarded request is framed, and sets the headers to
 * match. Node does not frame a body by itself for every method, and unframed
 * bytes on a connection read as a second request the checks never saw.
 * Returns whether there is a body to pipe.
 */
export function frameBody(incoming, headers) {
  delete headers["transfer-encoding"];
  if (incoming["transfer-encoding"] !== undefined) {
    delete headers["content-length"];
    headers["transfer-encoding"] = "chunked";
    return true;
  }
  const length = Number(incoming["content-length"] ?? 0);
  if (Number.isInteger(length) && length > 0) {
    headers["content-length"] = String(length);
    return true;
  }
  delete headers["content-length"];
  return false;
}

// A handler that throws must cost one request, not the gateway and the run.
const guarded = (onError, fn) => (...args) => {
  try {
    return fn(...args);
  } catch {
    onError();
  }
};

function harden(server) {
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = 30_000;
  server.maxConnections = MAX_CONNECTIONS;
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });
}

const denyText = (target, reason) => {
  const why = {
    "not-allowed": `${target} is not on the allow list. The owner can add the host to "sandbox.egress.allow" in config.json.`,
    "ip-literal": `${target} is an IP address. Only allowed host names can be reached.`,
    "port-not-allowed": `${target} uses a port that is not allowed. The owner can add it to "sandbox.egress.ports" in config.json.`,
    "private-address": `${target} resolves to a private or local address, which is never reachable from a sandbox.`,
    "dns-failed": `${target} could not be resolved.`,
  }[reason];
  return `crewlead egress: ${why ?? `${target} was refused.`}\n`;
};

/** "host:port" or "[v6]:port" into its parts; null when it is neither. */
export function parseAuthority(authority) {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\[\]\s/]+)):(\d{1,5})$/.exec(String(authority ?? ""));
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1] ?? m[2], port };
}

// ---------------------------------------------------------------------------
// The gateway
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   runId: string, secret: string, credential: string, credentialKind: "oauth" | "apiKey",
 *   allow: string[], ports: number[], logFile: string,
 * }} config
 * @param {{
 *   lookup?: typeof dnsLookup,
 *   dial?: (address: string, port: number) => import("node:net").Socket,
 *   forward?: typeof httpRequest,
 *   upstream?: (options: object) => import("node:http").ClientRequest,
 *   writeLog?: typeof appendFileSync,
 * }} [deps] Seams for the tests; the defaults are the real network.
 */
export function createGateway(config, deps = {}) {
  const lookup = deps.lookup ?? dnsLookup;
  const dial = deps.dial ?? ((address, port) => netConnect({ host: address, port }));
  const forward = deps.forward ?? httpRequest;
  const deny = createDenyLog(config.logFile, config.runId, deps.writeLog);
  const ports = new Set(config.ports);

  // The same checks for a tunnel and for a plain request. Returns the checked
  // address to connect to, or throws Denied.
  async function vet(kind, host, port) {
    const name = normalizeHost(host);
    try {
      if (isIP(name)) throw new Denied("ip-literal", "ip literal");
      if (!ports.has(port)) throw new Denied("port-not-allowed", "port");
      if (!hostAllowed(name, config.allow)) throw new Denied("not-allowed", "host");
      return await resolvePublic(name, lookup);
    } catch (err) {
      if (err instanceof Denied) deny(kind, name, port, err.reason);
      throw err;
    }
  }

  // ---- Forward proxy ----

  const proxy = createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "");
    } catch {
      url = null;
    }
    if (!url || url.protocol !== "http:") {
      res.writeHead(400, { "content-type": "text/plain", connection: "close" });
      res.end("crewlead egress: this is a forward proxy. Use it through HTTP_PROXY and HTTPS_PROXY.\n");
      return;
    }
    const port = Number(url.port || 80);
    const target = `${url.hostname}:${port}`;
    vet("http", url.hostname.replace(/^\[|\]$/g, ""), port).then(
      guarded(() => res.destroy(), (address) => {
        // The client left while the name was being checked.
        if (res.destroyed) return;
        const headers = { ...forwardableHeaders(req.headers), host: url.host };
        const hasBody = frameBody(req.headers, headers);
        const up = forward(
          {
            host: address,
            port,
            method: req.method,
            path: url.pathname + url.search,
            headers,
            timeout: TUNNEL_IDLE_MS,
            // One connection per request: nothing of one request can be left
            // on a socket for the next.
            agent: false,
          },
          guarded(() => res.destroy(), (answer) => {
            answer.on("error", () => res.destroy());
            res.writeHead(answer.statusCode || 502, forwardableHeaders(answer.headers));
            answer.pipe(res);
          }),
        );
        up.on("timeout", () => up.destroy(new Error("upstream timed out")));
        up.on("error", () => {
          // Half an answer cannot be turned into an error page any more.
          if (res.headersSent) return res.destroy();
          res.writeHead(502, { "content-type": "text/plain" });
          res.end(`crewlead egress: could not reach ${target}.\n`);
        });
        res.on("close", () => {
          if (!res.writableFinished) up.destroy();
        });
        if (hasBody) req.pipe(up);
        else up.end();
      }),
      (err) => {
        const reason = err instanceof Denied ? err.reason : "error";
        res.writeHead(403, { "content-type": "text/plain", "x-crewlead-egress": reason, connection: "close" });
        res.end(denyText(target, reason));
      },
    );
  });

  proxy.on("connect", (req, client, head) => {
    // Attached first: a client that goes away mid check must not crash the process.
    client.on("error", () => client.destroy());
    const refuse = (status, reason, text) => {
      if (!client.writable) return client.destroy();
      // A client that keeps its side open after the answer would hold one of
      // the few connection slots for the rest of the run.
      client.resume();
      client.setTimeout(CONNECT_TIMEOUT_MS, () => client.destroy());
      client.end(
        `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nX-Crewlead-Egress: ${reason}\r\n` +
          `Content-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`,
        () => client.destroy(),
      );
    };
    // Lets what is still buffered for the other side go out before the close.
    const finish = (socket, hadError) => {
      if (hadError || socket.destroyed) return socket.destroy();
      socket.end();
      setTimeout(() => socket.destroy(), CONNECT_TIMEOUT_MS).unref();
    };
    const authority = parseAuthority(req.url);
    if (!authority) return refuse("400 Bad Request", "bad-request", "crewlead egress: CONNECT needs host:port.\n");
    const target = `${authority.host}:${authority.port}`;
    vet("connect", authority.host, authority.port).then(
      guarded(() => client.destroy(), (address) => {
        if (client.destroyed) return;
        const upstream = dial(address, authority.port);
        let open = false;
        const end = () => {
          client.destroy();
          upstream.destroy();
        };
        const timer = setTimeout(() => {
          if (open) return;
          upstream.destroy();
          refuse("504 Gateway Timeout", "timeout", `crewlead egress: ${target} did not answer in time.\n`);
        }, CONNECT_TIMEOUT_MS);
        upstream.once("connect", () => {
          open = true;
          clearTimeout(timer);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
          client.setTimeout(TUNNEL_IDLE_MS, end);
          upstream.setTimeout(TUNNEL_IDLE_MS, end);
        });
        upstream.on("error", () => {
          clearTimeout(timer);
          if (open) end();
          else refuse("502 Bad Gateway", "unreachable", `crewlead egress: could not reach ${target}.\n`);
        });
        upstream.on("close", (hadError) => finish(client, hadError));
        client.on("close", (hadError) => {
          clearTimeout(timer);
          if (open) finish(upstream, hadError);
          else upstream.destroy();
        });
      }),
      (err) => {
        const reason = err instanceof Denied ? err.reason : "error";
        refuse("403 Forbidden", reason, denyText(target, reason));
      },
    );
  });
  harden(proxy);

  // ---- Claude API relay ----

  // The custom lookup keeps the name for TLS (SNI and the certificate check)
  // while the connection goes to an address that passed the same checks.
  const safeLookup = (hostname, options, callback) => {
    resolvePublic(hostname, lookup).then(
      (address) => {
        const family = isIP(address);
        if (options?.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      (err) => callback(err),
    );
  };
  const agent = new HttpsAgent({ keepAlive: true, maxSockets: 32 });
  const upstream =
    deps.upstream ??
    ((options) => httpsRequest({ ...options, hostname: UPSTREAM_HOST, port: 443, lookup: safeLookup, agent }));

  // Errors in the shape of the Claude API, so Claude Code shows the message.
  const apiError = (res, status, type, message) => {
    if (res.headersSent) return res.destroy();
    const body = JSON.stringify({ type: "error", error: { type, message: `crewlead gateway: ${message}` } });
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  };

  const api = createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "", "http://gateway");
    } catch {
      return apiError(res, 400, "invalid_request_error", "the request path is not valid");
    }
    const method = req.method ?? "GET";
    if (url.pathname === "/healthz" && method === "GET") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("ok\n");
    }
    // Claude Code warms the connection with this before it sends anything. It
    // carries nothing, so it is answered here and never goes upstream.
    if (url.pathname === "/api/hello" && (method === "HEAD" || method === "GET")) {
      res.writeHead(200);
      return res.end();
    }
    if (!secretMatches(presentedSecret(req.headers), config.secret)) {
      return apiError(res, 401, "authentication_error", "wrong or missing run secret");
    }
    // The parsed path, not the raw one: "/v1/messages/../x" must be judged as
    // what the upstream would see. An encoded slash could hide a second path.
    if (/%2f|%5c/i.test(url.pathname) || !apiRouteAllowed(method, url.pathname)) {
      deny("api", UPSTREAM_HOST, 443, "path-not-allowed", `${method} ${url.pathname}`);
      return apiError(res, 404, "not_found_error", `${method} ${printable(url.pathname, 120)} is not relayed`);
    }
    if (Number(req.headers["content-length"] ?? 0) > API_MAX_BODY) {
      return apiError(res, 413, "request_too_large", "the request body is too large");
    }

    const headers = forwardableHeaders(req.headers);
    delete headers.host;
    delete headers.cookie;
    const hasBody = frameBody(req.headers, headers);
    // A body on a GET has no meaning here and no framing upstream.
    if (hasBody && method !== "POST") {
      return apiError(res, 400, "invalid_request_error", `${method} takes no body`);
    }
    applyCredential(headers, config.credentialKind, config.credential);

    let up;
    try {
      up = upstream({ method, path: url.pathname + url.search, headers, timeout: API_IDLE_MS });
    } catch {
      return apiError(res, 502, "api_error", "could not start the upstream request");
    }
    // Tearing the upstream down raises its own error; only the first failure
    // may write the answer.
    let failed = false;
    const fail = (status, type, message) => {
      if (failed) return;
      failed = true;
      apiError(res, status, type, message);
    };
    up.on("response", guarded(() => res.destroy(), (answer) => {
      answer.on("error", () => res.destroy());
      res.writeHead(answer.statusCode || 502, forwardableHeaders(answer.headers));
      // Streamed answers arrive event by event. Send the headers now and never
      // hold a chunk back, or the agent sees nothing until the answer is over.
      res.flushHeaders();
      res.socket?.setNoDelay(true);
      answer.pipe(res);
    }));
    up.on("timeout", () => up.destroy(new Error("upstream timed out")));
    up.on("error", () => {
      // Never the error text: it can name headers.
      fail(502, "api_error", `could not reach ${UPSTREAM_HOST}`);
    });
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });

    let received = 0;
    req.on("data", (chunk) => {
      received += chunk.length;
      if (received > API_MAX_BODY) {
        fail(413, "request_too_large", "the request body is too large");
        req.unpipe(up);
        up.destroy();
      }
    });
    req.on("error", () => up.destroy());
    if (hasBody) req.pipe(up);
    else up.end();
  });
  harden(api);
  // A long prompt upload is fine; a client that never finishes its request is not.
  api.requestTimeout = 5 * 60_000;

  return {
    proxy,
    api,
    /** @param {string} host @param {number} proxyPort @param {number} apiPort */
    async listen(host, proxyPort, apiPort) {
      const up = (server, port) =>
        new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, host, () => {
            server.off("error", reject);
            resolve(server.address().port);
          });
        });
      return { proxyPort: await up(proxy, proxyPort), apiPort: await up(api, apiPort) };
    },
    async close() {
      agent.destroy();
      for (const server of [proxy, api]) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve(undefined)));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Start up (only when run as a script)
// ---------------------------------------------------------------------------

/** The address this container has inside a subnet such as "172.18.0.0/16". */
export function addressInSubnet(subnet, interfaces = networkInterfaces()) {
  const [net, prefix] = String(subnet).split("/");
  if (isIP(net) !== 4 || !/^\d+$/.test(prefix ?? "")) throw new Error(`"${subnet}" is not an IPv4 subnet`);
  const range = new BlockList();
  range.addSubnet(net, Number(prefix), "ipv4");
  for (const list of Object.values(interfaces)) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && range.check(item.address, "ipv4")) return item.address;
    }
  }
  return null;
}

export function readConfig(file, read = readFileSync) {
  const raw = JSON.parse(read(file, "utf8"));
  const problems = [];
  const need = (ok, text) => ok || problems.push(text);
  need(typeof raw.runId === "string" && raw.runId, "runId is missing");
  need(typeof raw.secret === "string" && raw.secret.length >= 32, "secret is missing or too short");
  need(raw.credentialKind === "oauth" || raw.credentialKind === "apiKey", 'credentialKind must be "oauth" or "apiKey"');
  need(Array.isArray(raw.allow) && raw.allow.every((h) => typeof h === "string"), "allow must be a list of hosts");
  need(
    Array.isArray(raw.ports) && raw.ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536),
    "ports must be a list of port numbers",
  );
  for (const key of ["credentialFile", "logFile"]) need(typeof raw[key] === "string" && raw[key], `${key} is missing`);
  for (const key of ["proxyPort", "apiPort"]) need(Number.isInteger(raw[key]), `${key} is missing`);
  need(typeof raw.listenSubnet === "string" || typeof raw.listenHost === "string", "listenSubnet is missing");
  if (problems.length) throw new Error(`gateway config: ${problems.join("; ")}`);

  const credential = read(raw.credentialFile, "utf8").trim();
  // A line break in it would let it add headers of its own.
  if (!credential || /[\s\x00-\x1f\x7f]/.test(credential)) {
    throw new Error("gateway config: the credential file is empty or holds more than one token");
  }
  return { ...raw, credential };
}

async function main() {
  const file = process.argv[2] ?? process.env.GATEWAY_CONFIG;
  if (!file) throw new Error("usage: gateway.mjs <config.json>");
  const config = readConfig(file);
  // Only the internal side: on the outer network nobody has business here.
  const host = config.listenHost ?? addressInSubnet(config.listenSubnet);
  if (!host) throw new Error(`gateway: no address in ${config.listenSubnet}; is the internal network attached?`);
  const gateway = createGateway(config);
  const bound = await gateway.listen(host, config.proxyPort, config.apiPort);
  console.log(
    `gateway: run ${config.runId}, proxy ${host}:${bound.proxyPort}, api ${host}:${bound.apiPort}, ` +
      `${config.allow.length} allowed hosts, credential kind ${config.credentialKind}`,
  );
  // Every socket has its own error handler; this is for the one that was
  // missed. The gateway holds no state worth dying for, and its death ends the
  // run. Only the message is printed: a stack could quote a header.
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    process.on(event, (err) => console.error(`gateway: ${event}: ${err instanceof Error ? err.message : "unknown"}`));
  }
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      // Open tunnels would keep the process alive past Docker's grace period.
      setTimeout(() => process.exit(0), 2_000).unref();
      void gateway.close().then(() => process.exit(0));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
