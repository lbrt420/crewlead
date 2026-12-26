// The browser half of the device bridge: a real Chrome on the host that the
// walker drives with curl, the way it drives the agent phone.
//
// The walker runs the site (next dev, port 3000) and the backend (port 4000)
// inside its sandbox. Chrome sends every request, localhost included, through
// a small proxy here that forwards localhost:3000 and :4000 to the sandbox and
// refuses the rest. So the page sees the usual http://localhost:3000 and :4000
// (CORS and cookies work as in dev), the owner's own dev servers on those
// ports are never touched, and the agent cannot browse anywhere else.

import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { config, hostPath } from "../config.mts";
import { hostEnv } from "./host-env.mts";

const CHROME = config.web?.chrome ?? "/usr/bin/google-chrome";
const PUPPETEER_FROM = config.web?.puppeteerFrom ? hostPath(config.web.puppeteerFrom) : path.resolve(import.meta.dirname, "../../node_modules/");
const PORTS = [3000, 4000];
const VIEW = { width: 1280, height: 800 };
const KEYS = new Set(["Enter", "Tab", "Escape", "Backspace", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End", "Space"]);

/* eslint-disable @typescript-eslint/no-explicit-any */
type Page = any;
type Browser = any;

export interface WebDriver {
  // Returns null when the route is not a web route.
  handle: (route: string, body: () => Promise<Record<string, unknown>>) => Promise<WebAnswer | null>;
  recordings: string[];
  recordStart: () => number | null;
  stopRecording: () => Promise<void>;
  resetRecording: () => void;
  close: () => Promise<void>;
}

export type WebAnswer = { status: number; json?: unknown; png?: Buffer };

export function createWebDriver(o: {
  issueId: string;
  sandboxIp: () => Promise<string>;
  reportShot: (name: string, png: Buffer) => Promise<string>;
  onFrame: (png: Buffer) => void;
  videoDir: string;
  log: (line: string) => void;
}): WebDriver {
  let browser: Browser | null = null;
  let page: Page | null = null;
  let proxy: HttpServer | null = null;
  let proxyPort = 0;
  const problems: string[] = [];
  const recordings: string[] = [];
  let recorder: { file: string; ready: Promise<{ stop: () => Promise<void> }> } | null = null;
  let started: number | null = null;
  let segment = 0;
  let frameTimer: NodeJS.Timeout | null = null;

  // The only places the browser may go: the site and the backend.
  const allowed = (hostname: string, port: string) =>
    (hostname === "localhost" || hostname === "127.0.0.1") && PORTS.includes(Number(port));

  async function startProxy(target: string) {
    const server = createHttpServer((req, res) => {
      let u: URL;
      try {
        u = new URL(req.url ?? "");
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (u.protocol !== "http:" || !allowed(u.hostname, u.port)) {
        res.writeHead(403).end("blocked");
        return;
      }
      const up = httpRequest(
        { host: target, port: Number(u.port), method: req.method, path: u.pathname + u.search, headers: req.headers },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      up.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(up);
    });
    // Websockets (the dev server's live reload) come as CONNECT tunnels.
    server.on("connect", (req, client, head) => {
      const [hostname, port] = String(req.url ?? "").split(":");
      if (!allowed(hostname, port)) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = connect(Number(port), target, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      const end = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on("error", end);
      upstream.on("error", end);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    proxy = server;
    return (server.address() as { port: number }).port;
  }

  let starting: Promise<Page> | null = null;
  function ensureBrowser(): Promise<Page> {
    if (page) return Promise.resolve(page);
    // A failed start is retried on the next call, from scratch.
    starting ??= launch().finally(() => (starting = null));
    return starting;
  }

  async function launch(): Promise<Page> {
    if (!proxyPort) proxyPort = await startProxy(await o.sandboxIp());
    const puppeteer = createRequire(PUPPETEER_FROM)("puppeteer-core");
    const b = await puppeteer.launch({
      executablePath: CHROME,
      headless: "new",
      // Chrome renders agent written pages: it gets no secrets from this process.
      env: hostEnv("chrome"),
      args: [
        `--proxy-server=http://127.0.0.1:${proxyPort}`,
        // "<-loopback>" makes localhost go through the proxy too.
        "--proxy-bypass-list=<-loopback>",
        // WebRTC and DNS do not use the proxy: page JS could otherwise send
        // STUN over UDP or leak data in DNS lookups. Chrome resolves nothing
        // itself; the proxy is an IP and localhost is excluded.
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1",
        "--no-first-run",
        "--disable-extensions",
        `--window-size=${VIEW.width},${VIEW.height}`,
      ],
      defaultViewport: VIEW,
    });
    try {
      // Page JS must not save downloads onto this PC.
      const cdp = await b.target().createCDPSession();
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
      const p = (await b.pages())[0] ?? (await b.newPage());
      // The site only: anything else would leave this PC from the agent's hand.
      await p.setRequestInterception(true);
      p.on("request", (req: any) => {
        const u = new URL(req.url());
        const local = (u.hostname === "localhost" && PORTS.includes(Number(u.port))) || u.protocol === "data:" || u.protocol === "blob:";
        if (local) return void req.continue();
        note(`blocked outside request (expected, not a bug): ${u.origin}`);
        return void req.abort("blockedbyclient");
      });
      p.on("console", (m: any) => {
        if (m.type() === "error" && !m.text().includes("ERR_BLOCKED_BY_CLIENT")) note(`console: ${m.text()}`);
      });
      p.on("pageerror", (e: Error) => note(`page error: ${e.message}`));
      p.on("response", (res: any) => {
        if (res.status() >= 500) note(`HTTP ${res.status()} ${res.url()}`);
      });
      browser = b;
      page = p;
    } catch (err) {
      await b.close().catch(() => {});
      throw err;
    }
    frameTimer = setInterval(() => {
      void page?.screenshot({ type: "png" }).then(o.onFrame, () => {});
    }, 2_000);
    o.log(`bridge: browser up, proxy on ${proxyPort}`);
    return page;
  }

  function note(line: string) {
    problems.push(line.slice(0, 300));
    if (problems.length > 50) problems.shift();
  }

  // One screencast for the whole walk: restarting it in segments left gaps
  // that the voice lines did not know about. The promise is kept at once, so
  // a stop that comes before the screencast started still stops it.
  async function startRecording() {
    if (recorder) return;
    await mkdir(o.videoDir, { recursive: true });
    const file = path.join(o.videoDir, `web-${String(segment++).padStart(3, "0")}.webm`);
    const ready = page.screencast({ path: file }) as Promise<{ stop: () => Promise<void> }>;
    recorder = { file, ready };
    try {
      await ready;
      // Voice line times count from the first filmed frame.
      started = Date.now();
    } catch (err) {
      if (recorder?.file === file) recorder = null;
      throw err;
    }
  }

  async function stopRecording() {
    started = null;
    const rec = recorder;
    recorder = null;
    if (!rec) return;
    const r = await rec.ready.catch(() => null);
    if (!r) return;
    await r.stop().catch(() => {});
    recordings.push(rec.file);
  }

  // Marks every visible control with a number the walker can act on.
  const listControls = () =>
    page.evaluate(() => {
      const sel = "a[href],button,input,select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=option],[role=combobox],[contenteditable=true],summary";
      const out: unknown[] = [];
      let n = 0;
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (box.width < 2 || box.height < 2 || style.visibility === "hidden" || style.display === "none") continue;
        if (box.bottom < 0 || box.top > innerHeight) continue;
        el.setAttribute("data-agent-ref", String(++n));
        const input = el as HTMLInputElement;
        const label =
          el.getAttribute("aria-label") ||
          (input.labels?.[0]?.innerText ?? "") ||
          el.innerText ||
          input.placeholder ||
          el.getAttribute("title") ||
          "";
        out.push({
          ref: n,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") ?? undefined,
          type: input.type || undefined,
          name: label.replace(/\s+/g, " ").trim().slice(0, 80),
          value: "value" in input && input.type !== "password" ? String(input.value ?? "").slice(0, 60) || undefined : undefined,
          checked: input.type === "checkbox" || input.type === "radio" ? input.checked : undefined,
          disabled: (input as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true" || undefined,
        });
      }
      const headings = Array.from(document.querySelectorAll<HTMLElement>("h1,h2,h3,[role=dialog] [role=heading]"))
        .map((h) => h.innerText.trim())
        .filter(Boolean)
        .slice(0, 12);
      return { url: location.href, title: document.title, headings, controls: out, scrolledTo: Math.round(scrollY), pageHeight: document.body.scrollHeight };
    });

  async function byRef(ref: unknown) {
    const n = Number(ref);
    if (!Number.isInteger(n) || n < 1) throw new Error("Give a ref from GET /web/ui");
    const el = await page.$(`[data-agent-ref="${n}"]`);
    if (!el) throw new Error(`No control ${n} on screen now: read GET /web/ui again`);
    return el;
  }

  const settle = () => new Promise((r) => setTimeout(r, 600));

  async function handle(route: string, body: () => Promise<Record<string, unknown>>): Promise<WebAnswer | null> {
    if (!route.includes(" /web/")) return null;
    const p = await ensureBrowser();
    switch (route) {
      case "POST /web/open": {
        const b = await body();
        const to = String(b.path ?? "/");
        if (!to.startsWith("/") || to.startsWith("//")) return { status: 400, json: { error: "bad_path", message: "A path on the site, like /company/login" } };
        const r = await p.goto(`http://localhost:3000${to}`, { waitUntil: "networkidle2", timeout: 90_000 }).catch((e: Error) => e);
        if (r instanceof Error) return { status: 200, json: { ok: false, error: r.message } };
        return { status: 200, json: { ok: true, status: r?.status() ?? null, url: p.url() } };
      }
      case "GET /web/ui":
        return { status: 200, json: await listControls() };
      case "GET /web/text": {
        const text: string = await p.evaluate(() => document.body.innerText);
        return { status: 200, json: { url: p.url(), text: text.replace(/\n{3,}/g, "\n\n").slice(0, 12_000) } };
      }
      case "GET /web/screen":
        return { status: 200, png: await p.screenshot({ type: "png" }) };
      case "POST /web/click": {
        const b = await body();
        if (b.ref !== undefined) await (await byRef(b.ref)).click();
        else await p.mouse.click(clamp(b.x, VIEW.width), clamp(b.y, VIEW.height));
        await settle();
        return { status: 200, json: { ok: true, url: p.url() } };
      }
      case "POST /web/type": {
        const b = await body();
        const text = String(b.text ?? "");
        if (text.length > 2000) return { status: 400, json: { error: "bad_text" } };
        const el = await byRef(b.ref);
        await el.click({ count: b.clear === false ? 1 : 3 });
        if (b.clear !== false) await p.keyboard.press("Backspace");
        await p.keyboard.type(text, { delay: 15 });
        await settle();
        return { status: 200, json: { ok: true } };
      }
      case "POST /web/select": {
        const b = await body();
        const el = await byRef(b.ref);
        const picked: string[] = await el.select(String(b.value ?? ""));
        await settle();
        return { status: 200, json: { ok: picked.length > 0, picked } };
      }
      case "POST /web/key": {
        const b = await body();
        const key = String(b.key ?? "");
        if (!KEYS.has(key)) return { status: 400, json: { error: "bad_key", keys: [...KEYS] } };
        await p.keyboard.press(key === "Space" ? " " : key);
        await settle();
        return { status: 200, json: { ok: true } };
      }
      case "POST /web/scroll": {
        const b = await body();
        const dy = Math.max(-5000, Math.min(5000, Number(b.dy) || 0));
        await p.mouse.wheel({ deltaY: dy });
        await settle();
        return { status: 200, json: { ok: true } };
      }
      case "GET /web/problems":
        return { status: 200, json: { problems: problems.splice(0) } };
      case "POST /web/shot": {
        const b = await body();
        const name = String(b.name ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
        if (!name) return { status: 400, json: { error: "bad_name" } };
        const file = await o.reportShot(`web-${name}`, await p.screenshot({ type: "png" }));
        return { status: 200, json: { ok: true, file } };
      }
      case "POST /web/record/start":
        await startRecording();
        return { status: 200, json: { ok: true } };
      case "POST /web/record/stop":
        await stopRecording();
        return { status: 200, json: { ok: true, segments: recordings.length } };
      default:
        return { status: 404, json: { error: "not_found" } };
    }
  }

  return {
    handle,
    recordings,
    recordStart: () => started,
    stopRecording,
    resetRecording: () => {
      recordings.length = 0;
    },
    close: async () => {
      if (frameTimer) clearInterval(frameTimer);
      await stopRecording().catch(() => {});
      await browser?.close().catch(() => {});
      if (proxy) await new Promise((r) => proxy!.close(r));
    },
  };
}

function clamp(v: unknown, max: number) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`Bad coordinate ${String(v)}`);
  return Math.round(n);
}

