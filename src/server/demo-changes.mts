// The Changes tab in demo mode: one file that grows a line every few seconds.

import type { RunRecord } from "../types.mts";

const LINES = [
  "export async function getBook(req, res) {",
  "  const id = Number(req.params.id);",
  "  if (!Number.isInteger(id) || id < 1) {",
  '    return res.status(404).json({ error: "BOOK_NOT_FOUND" });',
  "  }",
  "  const cached = cache.get(id);",
  "  if (cached) return res.json(cached);",
  "  const book = await books.findById(id);",
  '  if (!book) return res.status(404).json({ error: "BOOK_NOT_FOUND" });',
  "  cache.set(id, book);",
  "  res.json(book);",
  "}",
];
const EVERY_MS = 3_000;

export async function demoChanges(run: RunRecord, file: string | null, startedAt: number) {
  const live = run.status === "running";
  const step = Math.floor((Date.now() - startedAt) / EVERY_MS);
  const grown = live ? 3 + (step % (LINES.length - 2)) : LINES.length;
  const files = (run.files ?? []).map((f, i) => ({ ...f, ...(i ? {} : { added: grown, removed: 2 }), binary: false, editedAt: live ? new Date(i ? startedAt : startedAt + step * EVERY_MS).toISOString() : null }));
  if (!file) return { live, total: files.length, files };
  const f = files.find((x) => x.path === file);
  if (!f) return { patch: "", cut: false };
  const added = f === files[0] ? LINES.slice(0, grown) : Array.from({ length: f.added }, (_, i) => `// demo line ${i + 1}`);
  const removed = ["export async function getBook(req, res) {", "  const book = await books.findById(req.params.id);"].slice(0, f.removed);
  return { patch: [`@@ -11,${removed.length + 1} +11,${added.length + 1} @@`, ' import { cache } from "../cache";', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n"), cut: false };
}
