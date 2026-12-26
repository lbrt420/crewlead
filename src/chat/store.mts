// Chats on disk: <dataDir>/chats/<id>.json holds the state, <id>.jsonl the
// messages, one per line. Changes to one chat queue up, so a tool call and a
// message from the owner never overwrite each other.

import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isChat, isChatMessage } from "../lib/guards.mts";
import type { Chat, ChatKind, ChatMessage, NewChatMessage } from "../types.mts";

export const CHAT_ID = /^c-[0-9a-f]{12}$/;
const now = () => new Date().toISOString();

export class ChatStore {
  dir: string;
  queues: Map<string, Promise<unknown>>;
  constructor(dir: string) {
    this.dir = dir;
    this.queues = new Map();
  }

  file(id: string, ext: string): string {
    if (!CHAT_ID.test(id)) throw new Error("bad chat id");
    return path.join(this.dir, `${id}.${ext}`);
  }

  async create({ kind, title }: { kind: ChatKind; title: string }): Promise<Chat> {
    const id = `c-${randomBytes(6).toString("hex")}`;
    const at = now();
    const chat: Chat = {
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

  async write(chat: Chat): Promise<void> {
    const file = this.file(chat.id, "json");
    await writeFile(`${file}.tmp`, JSON.stringify(chat, null, 2), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  async get(id: string): Promise<Chat | null> {
    if (!CHAT_ID.test(id)) return null;
    const raw = await readFile(this.file(id, "json"), "utf8").catch(() => null);
    if (!raw) return null;
    const chat: unknown = JSON.parse(raw);
    // A file that is not a chat counts as no chat: nothing is built on its fields.
    return isChat(chat) ? chat : null;
  }

  async list(): Promise<Chat[]> {
    const files = await readdir(this.dir).catch((): string[] => []);
    const chats = await Promise.all(files.filter((f) => f.endsWith(".json")).map((f) => this.get(f.slice(0, -5))));
    return chats.filter((c) => c !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // Runs fn with the fresh chat, then saves it. fn may return a value.
  update<T>(id: string, fn: (chat: Chat) => T | Promise<T>): Promise<T> {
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

  async messages(id: string): Promise<ChatMessage[]> {
    const raw = await readFile(this.file(id, "jsonl"), "utf8").catch(() => "");
    // A line cut off by a crash still counts, or later indexes would shift.
    const damaged: ChatMessage = { at: null, role: "error", text: "This message was damaged." };
    return raw.split("\n").filter(Boolean).map((line) => {
      try {
        const message: unknown = JSON.parse(line);
        return isChatMessage(message) ? message : damaged;
      } catch {
        return damaged;
      }
    });
  }

  add(id: string, message: NewChatMessage): Promise<ChatMessage> {
    const line: ChatMessage = { at: now(), ...message };
    return this.update(id, async (chat) => {
      await appendFile(this.file(id, "jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
      // Lets a page that shows no messages tell there is something new to read.
      if (message.role === "lead" && line.at) chat.leadAt = line.at;
      return line;
    });
  }
}
