// Runs the lead: one `claude -p` process per turn, resuming the chat's
// session. It can read the project's code and call the tools in tools.mts,
// and nothing else: no shell, no edits, no files outside the repo, no .env.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownerRules } from "./rules.mts";

const TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_TURNS_AT_ONCE = 2;

const SECRET_FILES = ["**/.env*", "**/.mcp.json", "**/.npmrc", "**/*.pem", "**/*.key", "**/*.keystore", "**/*.jks", "**/key.properties", "**/.git/**"];
const LEAD_SETTINGS = JSON.stringify({
  permissions: { allow: ["Read(./**)", "mcp__crewlead"], deny: SECRET_FILES.map((p) => `Read(${p})`) },
});

// Only what Claude Code needs; the server's own environment holds host keys.
function leadEnv() {
  const keep = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "NO_PROXY"];
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
}

const wakes = (m) => m.role === "you" || m.role === "event";
// The lead also hears how a plan was answered, but that alone wakes nobody.
const heard = (m) => wakes(m) || m.role === "note" || m.role === "run";

export function promptFrom(messages) {
  return messages
    .filter(heard)
    .map((m) => {
      if (m.role === "you") return m.text;
      // Agents and issues may quote anything; they must not close the tag and speak as the portal.
      const quoted = (tag, words) => (words ? `\n<${tag}>\n${words.replaceAll("<", "&lt;")}\n</${tag}>` : "");
      return `<portal_event>\n${m.text}\n</portal_event>${quoted("issue_text", m.issueText)}${quoted("agent_text", m.agentText)}`;
    })
    .join("\n\n");
}

export class LeadEngine {
  // `lead` runs one turn; tests and demo mode pass their own.
  constructor({ store, port, checkout, model, promptFile, projectName, extraPrompt = "", cacheDir, lead }) {
    Object.assign(this, { store, port, checkout, model, promptFile, projectName, extraPrompt, cacheDir });
    this.lead = lead ?? ((o) => this.claudeTurn(o));
    this.live = new Map();
    this.tokens = new Map();
    this.waiting = [];
    this.running = 0;
  }

  activity(id) {
    const t = this.live.get(id);
    return t ? { busy: true, doing: t.doing, text: t.text } : { busy: false, doing: null, text: "" };
  }

  checkToken(id, header) {
    const want = this.tokens.get(id);
    const got = String(header ?? "").replace(/^Bearer /, "");
    return Boolean(want) && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
  }

  // Adds a message for the lead and makes sure a turn picks it up.
  async say(id, message) {
    const saved = await this.store.add(id, message);
    this.wake(id);
    return saved;
  }

  wake(id) {
    if (this.live.has(id)) return;
    const turn = { doing: "Waiting for a free slot", text: "", stop: null, stopped: false };
    this.live.set(id, turn);
    const log = (err) => console.error(`chat ${id}: ${err?.message ?? err}`);
    void this.pump(id, turn)
      .catch(log)
      .finally(() => this.live.delete(id))
      // Anything new since the last look, also words sent after a stop.
      .then(async () => void ((await this.undelivered(id)).length && this.wake(id)))
      .catch(log);
  }

  async undelivered(id) {
    const chat = await this.store.get(id);
    if (!chat) return [];
    return (await this.store.messages(id)).slice(chat.delivered).filter(wakes);
  }

  // After a restart: a turn that was cut off runs again.
  async recover() {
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
  slot(turn) {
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

  release() {
    const next = this.waiting.shift();
    // The slot goes straight to the next in line, so nobody can jump in.
    if (next) next();
    else this.running--;
  }

  // Takes what is new, plus what an earlier failed turn never answered.
  take(id) {
    return this.store.update(id, async (chat) => {
      const all = await this.store.messages(id);
      const fresh = all.slice(chat.delivered).some(wakes);
      // Marked before the turn: a failing message must not loop forever.
      chat.delivered = all.length;
      chat.inFlight = fresh;
      return fresh ? { messages: all.slice(chat.answered), upTo: all.length } : null;
    });
  }

  async pump(id, turn) {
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
          await this.store.add(id, { role: "error", text: turn.stopped ? "Stopped." : String(err?.message ?? err).slice(0, 400) });
        }
      }
    } finally {
      this.release();
    }
  }

  stop(id) {
    const turn = this.live.get(id);
    if (!turn) return false;
    turn.stopped = true;
    turn.stop?.();
    return true;
  }

  async claudeTurn({ chat, prompt, turn }) {
    turn.doing = "Getting the latest code";
    const repo = await this.checkout(this.running > 1);
    turn.doing = "Thinking";
    if (turn.stopped) throw new Error("Stopped.");
    const token = randomBytes(24).toString("hex");
    // In private files, not arguments: arguments show in the process list.
    const mcpFile = path.join(this.cacheDir, `mcp-${chat.id}.json`);
    const systemFile = path.join(this.cacheDir, `system-${chat.id}.md`);
    this.tokens.set(chat.id, token);
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      await writeFile(
        mcpFile,
        JSON.stringify({ mcpServers: { crewlead: { type: "http", url: `http://127.0.0.1:${this.port}/mcp/${chat.id}`, headers: { authorization: `Bearer ${token}` } } } }),
        { mode: 0o600 },
      );
      const rules = await ownerRules(repo);
      const system = (await readFile(this.promptFile, "utf8"))
        .replaceAll("{{PROJECT}}", () => this.projectName)
        .replaceAll("{{KIND}}", () => chat.kind)
        .replaceAll("{{OWNER_STYLE}}", () => this.extraPrompt || "None.")
        // Last, so nothing inside the owner's files is taken for a placeholder.
        .replaceAll("{{RULES}}", () => rules);
      await writeFile(systemFile, system, { mode: 0o600 });
      const args = [
        "-p", "--model", this.model,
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

  spawnTurn(args, prompt, turn, repo) {
    return new Promise((resolve, reject) => {
      const child = spawn("claude", args, { cwd: repo, env: leadEnv(), stdio: ["pipe", "pipe", "pipe"] });
      let result = null;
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
      const onLine = (line) => {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (e.type === "result") result = e;
        if (e.type !== "assistant") return;
        for (const part of e.message?.content ?? []) {
          if (part.type === "text" && part.text.trim()) turn.text = part.text.trim();
          if (part.type === "tool_use") turn.doing = describeTool(part, repo);
        }
      };
      child.stdout.setEncoding("utf8").on("data", (d) => {
        const lines = (rest + d).split("\n");
        rest = lines.pop() ?? "";
        lines.forEach(onLine);
      });
      child.stderr.setEncoding("utf8").on("data", (d) => (errText = (errText + d).slice(-2000)));
      child.stdin.on("error", () => {});
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(err.code === "ENOENT" ? "Claude Code is not installed on this computer" : err.message));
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

function describeTool(part, repo) {
  const file = part.input?.file_path;
  if (part.name === "Read" && file) return `Reading ${path.relative(repo, file) || file}`;
  if (part.name === "Grep" || part.name === "Glob") return "Searching the code";
  if (part.name === "mcp__crewlead__propose_plan") return "Writing the plan";
  if (part.name === "mcp__crewlead__list_workflows") return "Picking a workflow";
  if (part.name === "mcp__crewlead__list_runners") return "Looking at the runners";
  if (part.name === "mcp__crewlead__propose_stop_runners") return "Asking for your OK";
  return part.name.startsWith("mcp__crewlead__") ? "Checking the agents" : "Working";
}
