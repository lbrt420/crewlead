// Per run activity feed: <dataDir>/events/<ISSUE>.jsonl, one JSON event per
// line. The dashboard tails it for the live timeline. Appends are serialised
// so lines never interleave.

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentStreamEvent, IterationResult } from "@ai-hero/sandcastle";

export type RunEvent =
  | { type: "phase"; phase: string; round: number; status: string; note?: string }
  | { type: "tool"; phase: string; round: number; name: string; args: string }
  | { type: "text"; phase: string; round: number; text: string }
  | { type: "usage"; phase: string; round: number; input: number; output: number; cacheRead: number }
  | { type: "note"; text: string; delivered: boolean }
  | { type: "check"; phase: string; round: number; step: string; result: string; evidence: string }
  | { type: "feedback"; text: string; iteration: number }
  // The run's place in the line for the agent phone (see lib/phone-queue.mts).
  | { type: "phone"; phase: string; round: number; status: "waiting" | "ready" | "none"; text: string; holder?: string };

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export class EventLog {
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, issueId: string) {
    this.file = path.join(dataDir, "events", `${issueId}.jsonl`);
  }

  async reset() {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, "");
  }

  add(event: RunEvent): Promise<void> {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
    const write = this.queue.then(() => appendFile(this.file, line));
    // A failed append must not stop later ones (same reasoning as RunState).
    this.queue = write.catch(() => {});
    return write;
  }

  // Feeds Sandcastle's live agent stream into the feed. Raw lines are skipped:
  // tool calls and the agent's own words are what a human wants to follow.
  streamHandler(phase: string, round: number) {
    return (e: AgentStreamEvent) => {
      if (e.type === "toolCall") {
        void this.add({ type: "tool", phase, round, name: e.name, args: clip(e.formattedArgs, 400) });
      } else if (e.type === "text" && e.message.trim()) {
        void this.add({ type: "text", phase, round, text: clip(e.message.trim(), 2000) });
      }
    };
  }

  usage(phase: string, round: number, iterations: readonly IterationResult[]) {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    for (const it of iterations) {
      input += (it.usage?.inputTokens ?? 0) + (it.usage?.cacheCreationInputTokens ?? 0);
      output += it.usage?.outputTokens ?? 0;
      cacheRead += it.usage?.cacheReadInputTokens ?? 0;
    }
    return this.add({ type: "usage", phase, round, input, output, cacheRead }).then(() => ({
      input,
      output,
      cacheRead,
    }));
  }
}

// Notes the owner sends from the dashboard while a run works. Each phase reads
// the ones not yet delivered and puts them in its prompt.
export class Notes {
  private readonly file: string;
  private delivered = 0;

  constructor(dataDir: string, issueId: string) {
    this.file = path.join(dataDir, "notes", `${issueId}.jsonl`);
  }

  // A rerun of the same issue must not inherit the last run's notes.
  async reset() {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, "");
  }

  async takeNew(): Promise<string[]> {
    const raw = await readFile(this.file, "utf8").catch(() => "");
    const notes = raw
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          const n = JSON.parse(l);
          return typeof n.text === "string" ? [n.text] : [];
        } catch {
          return [];
        }
      });
    const fresh = notes.slice(this.delivered);
    this.delivered = notes.length;
    return fresh;
  }
}

export function notesBlock(notes: string[]): string {
  if (!notes.length) return "None.";
  return notes.map((n) => `- ${n.replace(/\n+/g, " ")}`).join("\n");
}
