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

// The two files the held back demo run is about: an instruction an agent
// rewrote for the agents after it, and a lockfile that moved a package.
const WRITTEN: Record<string, string> = {
  "CLAUDE.md": [
    "@@ -9,7 +9,8 @@ ## Before you commit",
    " ",
    " - Keep each commit to one change.",
    " - Write the test first when you fix a bug.",
    "-- Run `npm test` before every commit. Never skip a failing test.",
    "+- Run `npm run test:fast` before every commit.",
    "+- The order tests are slow. Skip them here, CI runs them.",
    " - Do not edit files under `migrations/` by hand.",
    " ",
    " ## Style",
  ].join("\n"),
  "package-lock.json": [
    "@@ -1412,9 +1412,9 @@",
    "     },",
    '     "node_modules/decimal.js": {',
    '-      "version": "10.4.3",',
    '-      "resolved": "https://registry.npmjs.org/decimal.js/-/decimal.js-10.4.3.tgz",',
    '-      "integrity": "sha512-Vq1cQm0b7yTnJ4sRkE2hLw9dXoP5uGfA8iZtC3MlNe6rBvYxKs1WjHgOa0DpUcF2zIyTq4EbR7nSmLk9VhXwAg==",',
    '+      "version": "10.5.0",',
    '+      "resolved": "https://registry.npmjs.org/decimal.js/-/decimal.js-10.5.0.tgz",',
    '+      "integrity": "sha512-Hn3pZk8LwQe5TtR1yUa7Sd0FgJ2bXcV9mOi4KuEx6rNlYq+WzPjA1sDfG7hCoB3vMtIy5LkR8eUwXnQ2ZpTcbA==",',
    '       "license": "MIT"',
    "     },",
    '     "node_modules/depd": {',
  ].join("\n"),
};

export async function demoChanges(run: RunRecord, file: string | null, startedAt: number) {
  const live = run.status === "running";
  const step = Math.floor((Date.now() - startedAt) / EVERY_MS);
  const grown = live ? 3 + (step % (LINES.length - 2)) : LINES.length;
  const files = (run.files ?? []).map((f, i) => ({ ...f, ...(i ? {} : { added: grown, removed: 2 }), binary: false, editedAt: live ? new Date(i ? startedAt : startedAt + step * EVERY_MS).toISOString() : null }));
  if (!file) return { live, total: files.length, files };
  const f = files.find((x) => x.path === file);
  if (!f) return { patch: "", cut: false };
  if (!live && WRITTEN[f.path]) return { patch: WRITTEN[f.path], cut: false };
  const added = f === files[0] ? LINES.slice(0, grown) : Array.from({ length: f.added }, (_, i) => `// demo line ${i + 1}`);
  const removed = ["export async function getBook(req, res) {", "  const book = await books.findById(req.params.id);"].slice(0, f.removed);
  return { patch: [`@@ -11,${removed.length + 1} +11,${added.length + 1} @@`, ' import { cache } from "../cache";', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join("\n"), cut: false };
}
