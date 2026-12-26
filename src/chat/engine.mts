// Runs the lead: one `claude -p` process per turn, resuming the chat's
// session. It can read the project's code and call the tools in tools.mts,
// and nothing else: no shell, no edits, no files outside the repo, no .env.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { asList, dig, errorCode, errorText, isRecord } from "../lib/guards.mts";
import type { Chat, ChatMessage, NewChatMessage } from "../types.mts";
import { ownerRules } from "./rules.mts";
import type { ChatStore } from "./store.mts";

const TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_TURNS_AT_ONCE = 2;

const SECRET_FILES = ["**/.env*", "**/.mcp.json", "**/.npmrc", "**/*.pem", "**/*.key", "**/*.keystore", "**/*.jks", "**/key.properties", "**/.git/**"];
const LEAD_SETTINGS = JSON.stringify({
  permissions: { allow: ["Read(./**)", "mcp__crewlead"], deny: SECRET_FILES.map((p) => `Read(${p})`) },
});

// Only what Claude Code needs; the server's own environment holds host keys.
function leadEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "NO_PROXY"];
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
}

const wakes = (m: ChatMessage) => m.role === "you" || m.role === "event";
// The lead also hears how a plan was answered, but that alone wakes nobody.
const heard = (m: ChatMessage) => wakes(m) || m.role === "note" || m.role === "run";

export function promptFrom(messages: ChatMessage[]): string {
  return messages
    .filter(heard)
    .map((m) => {
      if (m.role === "you") return m.text;
      // Agents and issues may quote anything; they must not close the tag and speak as the portal.
      const quoted = (tag: string, words: string | null | undefined) => (words ? `\n<${tag}>\n${words.replaceAll("<", "&lt;")}\n</${tag}>` : "");
      return `<portal_event>\n${m.text}\n</portal_event>${quoted("issue_text", m.issueText)}${quoted("agent_text", m.agentText)}`;
    })
    .join("\n\n");
}

/** One turn of the lead while it runs: what the page shows, and how to stop it. */
export interface Turn {
  doing: string;
  text: string;
  stop: (() => void) | null;
  stopped: boolean;
}

export interface TurnInput {
  chat: Chat;
  prompt: string;
  turn: Turn;
}

export type Lead = (o: TurnInput) => Promise<string>;

// Only a real Claude turn needs the last six; tests and demo mode bring their own `lead`.
export interface LeadEngineOptions {
  store: ChatStore;
  lead?: Lead;
  port?: number;
  checkout?: (inUse: boolean) => Promise<string>;
  model?: string;
  promptFile?: string;
  projectName?: string;
  extraPrompt?: string;
  cacheDir?: string;
}

// The verdict line of Claude's stream: only these two fields are read.
type TurnResult = Record<string, unknown>;

export class LeadEngine {
  store: ChatStore;
  port: number | undefined;
  checkout: ((inUse: boolean) => Promise<string>) | undefined;
  model: string | undefined;
  promptFile: string | undefined;
  projectName: string | undefined;
  extraPrompt: string;
  cacheDir: string | undefined;
  lead: Lead;
  live: Map<string, Turn>;
  tokens: Map<string, string>;
  waiting: (() => void)[];
  running: number;

  // `lead` runs one turn; tests and demo mode pass their own.
  constructor({ store, port, checkout, model, promptFile, projectName, extraPrompt = "", cacheDir, lead }: LeadEngineOptions) {
    this.store = store;
    this.port = port;
    this.checkout = checkout;
    this.model = model;
    this.promptFile = promptFile;
    this.projectName = projectName;
    this.extraPrompt = extraPrompt;
    this.cacheDir = cacheDir;
    this.lead = lead ?? ((o) => this.claudeTurn(o));
    this.live = new Map();
    this.tokens = new Map();
    this.waiting = [];
    this.running = 0;
  }

  activity(id: string): { busy: boolean; doing: string | null; text: string } {
    const t = this.live.get(id);
    return t ? { busy: true, doing: t.doing, text: t.text } : { busy: false, doing: null, text: "" };
  }

  checkToken(id: string, header: unknown): boolean {
    const want = this.tokens.get(id);
    const got = String(header ?? "").replace(/^Bearer /, "");
    return want !== undefined && want !== "" && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
  }

  // Adds a message for the lead and makes sure a turn picks it up.
  async say(id: string, message: NewChatMessage): Promise<ChatMessage> {
    const saved = await this.store.add(id, message);
    this.wake(id);
    return saved;
  }

  wake(id: string): void {
    if (this.live.has(id)) return;
    const turn: Turn = { doing: "Waiting for a free slot", text: "", stop: null, stopped: false };
    this.live.set(id, turn);
    const log = (err: unknown) => console.error(`chat ${id}: ${errorText(err)}`);
    void this.pump(id, turn)
      .catch(log)
      .finally(() => this.live.delete(id))
      // Anything new since the last look, also words sent after a stop.
      .then(async () => void ((await this.undelivered(id)).length && this.wake(id)))
      .catch(log);
  }

  async undelivered(id: string): Promise<ChatMessage[]> {
    const chat = await this.store.get(id);
    if (!chat) return [];
    return (await this.store.messages(id)).slice(chat.delivered).filter(wakes);
  }

  // After a restart: a turn that was cut off runs again.
  async recover(): Promise<void> {
    for (const { id, inFlight } of await this.store.list()) {
      if (inFlight) {
        await this.store.update(id, (c) => {
          c.delivered = c.answered;
          c.inFlight = false;
        });
      }
      if ((await this.undelivered(id)).length) this.wake(id);
    }
  }

  // Resolves to false when the turn was stopped while it waited.
  slot(turn: Turn): Promise<boolean> {
    if (this.running < MAX_TURNS_AT_ONCE) {
      this.running++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const entry = () => resolve(true);
      this.waiting.push(entry);
      turn.stop = () => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        resolve(false);
      };
    });
  }

  release(): void {
    const next = this.waiting.shift();
    // The slot goes straight to the next in line, so nobody can jump in.
    if (next) next();
    else this.running--;
  }

  // Takes what is new, plus what an earlier failed turn never answered.
  take(id: string): Promise<{ messages: ChatMessage[]; upTo: number } | null> {
    return this.store.update(id, async (chat) => {
      const all = await this.store.messages(id);
      const fresh = all.slice(chat.delivered).some(wakes);
      // Marked before the turn: a failing message must not loop forever.
      chat.delivered = all.length;
      chat.inFlight = fresh;
      return fresh ? { messages: all.slice(chat.answered), upTo: all.length } : null;
    });
  }

  async pump(id: string, turn: Turn): Promise<void> {
    if (!(await this.slot(turn))) {
      await this.take(id);
      await this.store.update(id, (c) => void (c.inFlight = false));
      await this.store.add(id, { role: "error", text: "Stopped." });
      return;
    }
    turn.stop = null;
    try {
      while (!turn.stopped) {
        const batch = await this.take(id);
        if (!batch) return;
        turn.doing = "Thinking";
        turn.text = "";
        try {
          const chat = await this.store.get(id);
          if (!chat) throw new Error(`No chat ${id}`);
          const text = await this.lead({ chat, prompt: promptFrom(batch.messages), turn });
          await this.store.update(id, (c) => {
            c.started = true;
            c.answered = batch.upTo;
            c.inFlight = false;
          });
          if (text.trim()) await this.store.add(id, { role: "lead", text: text.trim() });
        } catch (err) {
          await this.store.update(id, (c) => {
            c.inFlight = false;
            // Claude may have stored a half made first session under this id.
            if (!c.started) c.sessionId = randomUUID();
          });
          await this.store.add(id, { role: "error", text: turn.stopped ? "Stopped." : errorText(err).slice(0, 400) });
        }
      }
    } finally {
      this.release();
    }
  }

  stop(id: string): boolean {
    const turn = this.live.get(id);
    if (!turn) return false;
    turn.stopped = true;
    turn.stop?.();
    return true;
  }

  async claudeTurn({ chat, prompt, turn }: TurnInput): Promise<string> {
    const { checkout, model, promptFile, cacheDir, projectName } = this;
    if (!checkout || !model || !promptFile || !cacheDir || projectName === undefined) throw new Error("The lead is not set up to run Claude");
    turn.doing = "Getting the latest code";
    const repo = await checkout(this.running > 1);
    turn.doing = "Thinking";
    if (turn.stopped) throw new Error("Stopped.");
    const token = randomBytes(24).toString("hex");
    // In private files, not arguments: arguments show in the process list.
    const mcpFile = path.join(cacheDir, `mcp-${chat.id}.json`);
    const systemFile = path.join(cacheDir, `system-${chat.id}.md`);
    this.tokens.set(chat.id, token);
    try {
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
      await writeFile(
        mcpFile,
        JSON.stringify({ mcpServers: { crewlead: { type: "http", url: `http://127.0.0.1:${this.port}/mcp/${chat.id}`, headers: { authorization: `Bearer ${token}` } } } }),
        { mode: 0o600 },
      );
      const rules = await ownerRules(repo);
      const system = (await readFile(promptFile, "utf8"))
        .replaceAll("{{PROJECT}}", () => projectName)
        .replaceAll("{{KIND}}", () => chat.kind)
        .replaceAll("{{OWNER_STYLE}}", () => this.extraPrompt || "None.")
        // Last, so nothing inside the owner's files is taken for a placeholder.
        .replaceAll("{{RULES}}", () => rules);
      await writeFile(systemFile, system, { mode: 0o600 });
      const args = [
        "-p", "--model", model,
        "--tools", "Read,Grep,Glob",
        "--strict-mcp-config", "--mcp-config", mcpFile,
        "--setting-sources", "", "--settings", LEAD_SETTINGS, "--permission-mode", "dontAsk",
        "--append-system-prompt-file", systemFile,
        "--output-format", "stream-json", "--verbose",
        ...(chat.started ? ["--resume", chat.sessionId] : ["--session-id", chat.sessionId]),
      ];
      return await this.spawnTurn(args, prompt, turn, repo);
    } finally {
      this.tokens.delete(chat.id);
      await Promise.all([mcpFile, systemFile].map((f) => rm(f, { force: true })));
    }
  }

  spawnTurn(args: string[], prompt: string, turn: Turn, repo: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("claude", args, { cwd: repo, env: leadEnv(), stdio: ["pipe", "pipe", "pipe"] });
      let result: TurnResult | null = null;
      let errText = "";
      let rest = "";
      let timedOut = false;
      const kill = () => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      };
      turn.stop = kill;
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, TURN_TIMEOUT_MS);
      const onLine = (line: string) => {
        let e: unknown;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        // Claude prints these, and what it prints follows what it read. A line
        // of another shape is skipped: thrown here, it would end the server.
        if (!isRecord(e)) return;
        if (e.type === "result") result = e;
        if (e.type !== "assistant") return;
        for (const part of asList(dig(e, "message", "content"))) {
          if (!isRecord(part)) continue;
          if (part.type === "text" && typeof part.text === "string" && part.text.trim()) turn.text = part.text.trim();
          if (part.type === "tool_use") turn.doing = describeTool(part, repo);
        }
      };
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        const lines = (rest + d).split("\n");
        rest = lines.pop() ?? "";
        lines.forEach(onLine);
      });
      child.stderr.setEncoding("utf8").on("data", (d: string) => (errText = (errText + d).slice(-2000)));
      child.stdin.on("error", () => {});
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(errorCode(err) === "ENOENT" ? "Claude Code is not installed on this computer" : err.message));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (rest) onLine(rest);
        if (timedOut) return reject(new Error("The lead took longer than 10 minutes and was stopped"));
        if (result && !result.is_error) return resolve(String(result.result ?? ""));
        reject(new Error(String(result?.result || errText.trim().split("\n").pop() || `Claude stopped with code ${code}`)));
      });
      child.stdin.end(prompt);
    });
  }
}

function describeTool(part: Record<string, unknown>, repo: string): string {
  const name = typeof part.name === "string" ? part.name : "";
  const file = dig(part, "input", "file_path");
  if (name === "Read" && typeof file === "string" && file) return `Reading ${path.relative(repo, file) || file}`;
  if (name === "Grep" || name === "Glob") return "Searching the code";
  if (name === "mcp__crewlead__propose_plan") return "Writing the plan";
  if (name === "mcp__crewlead__list_workflows") return "Picking a workflow";
  if (name === "mcp__crewlead__list_runners") return "Looking at the runners";
  if (name === "mcp__crewlead__propose_stop_runners") return "Asking for your OK";
  return name.startsWith("mcp__crewlead__") ? "Checking the agents" : "Working";
}
