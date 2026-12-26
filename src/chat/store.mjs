// Chats on disk: <dataDir>/chats/<id>.json holds the state, <id>.jsonl the
// messages, one per line. Changes to one chat queue up, so a tool call and a
// message from the owner never overwrite each other.

import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const CHAT_ID = /^c-[0-9a-f]{12}$/;
const now = () => new Date().toISOString();

export class ChatStore {
  constructor(dir) {
    this.dir = dir;
    this.queues = new Map();
  }

  file(id, ext) {
    if (!CHAT_ID.test(id)) throw new Error("bad chat id");
    return path.join(this.dir, `${id}.${ext}`);
  }

  async create({ kind, title }) {
    const id = `c-${randomBytes(6).toString("hex")}`;
    const at = now();
    const chat = {
      id,
      kind,
      title,
      sessionId: randomUUID(),
      // True once Claude has stored the session, so later turns resume it.
      started: false,
      // Messages handed to a turn, and messages a turn really answered. A turn
      // that failed leaves a gap, and the next one gets those words again.
      delivered: 0,
      answered: 0,
      inFlight: false,
      plan: null,
      runId: null,
      // The last finished attempt the lead was told about.
      reported: null,
      createdAt: at,
      updatedAt: at,
    };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.write(chat);
    return chat;
  }

  async write(chat) {
    const file = this.file(chat.id, "json");
    await writeFile(`${file}.tmp`, JSON.stringify(chat, null, 2), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  async get(id) {
    if (!CHAT_ID.test(id)) return null;
    const raw = await readFile(this.file(id, "json"), "utf8").catch(() => null);
    return raw ? JSON.parse(raw) : null;
  }

  async list() {
    const files = await readdir(this.dir).catch(() => []);
    const chats = await Promise.all(files.filter((f) => f.endsWith(".json")).map((f) => this.get(f.slice(0, -5))));
    return chats.filter(Boolean).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // Runs fn with the fresh chat, then saves it. fn may return a value.
  update(id, fn) {
    const next = (this.queues.get(id) ?? Promise.resolve()).then(async () => {
      const chat = await this.get(id);
      if (!chat) throw new Error(`No chat ${id}`);
      const out = await fn(chat);
      chat.updatedAt = now();
      await this.write(chat);
      return out;
    });
    this.queues.set(id, next.catch(() => {}));
    return next;
  }

  async messages(id) {
    const raw = await readFile(this.file(id, "jsonl"), "utf8").catch(() => "");
    return raw.split("\n").filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        // A line cut off by a crash still counts, or later indexes would shift.
        return [{ at: null, role: "error", text: "This message was damaged." }];
      }
    });
  }

  add(id, message) {
    const line = { at: now(), ...message };
    return this.update(id, async (chat) => {
      await appendFile(this.file(id, "jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
      // Lets a page that shows no messages tell there is something new to read.
      if (message.role === "lead") chat.leadAt = line.at;
      return line;
    });
  }
}
