// Text work for filing an issue, without any network: the tracker template as
// markdown, the comment's placeholders, and ids that stay the same on a retry.

import { createHash } from "node:crypto";
import { asList, dig, isNumber, isRecord, isString } from "./guards.mts";

export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const isPriority = (v: unknown): v is Priority => PRIORITIES.some((p) => p === v);

const MARKS: Record<string, [string, string]> = { strong: ["**", "**"], em: ["_", "_"], strike: ["~~", "~~"], code: ["`", "`"] };

function inline(node: unknown): string {
  if (!isRecord(node)) return "";
  if (node.type === "hard_break") return "\n";
  if (node.type !== "text" || !isString(node.text)) return asList(node.content).map(inline).join("");
  let text = node.text;
  for (const mark of asList(node.marks)) {
    const type = dig(mark, "type");
    const href = dig(mark, "attrs", "href");
    if (type === "link" && isString(href)) text = `[${text}](${href})`;
    else if (isString(type) && Object.hasOwn(MARKS, type)) text = `${MARKS[type][0]}${text}${MARKS[type][1]}`;
  }
  return text;
}

const indent = (text: string, by: string): string => text.split("\n").map((l, i) => (i && l ? by + l : l)).join("\n");

function block(node: unknown): string {
  if (!isRecord(node)) return "";
  const kids = asList(node.content);
  const type = isString(node.type) ? node.type : "";
  if (type === "heading") {
    const level = dig(node, "attrs", "level");
    return `${"#".repeat(isNumber(level) ? Math.min(Math.max(level, 1), 6) : 1)} ${inline(node)}`;
  }
  if (type === "code_block") {
    const code = kids.map((k) => (isString(dig(k, "text")) ? String(dig(k, "text")) : "")).join("");
    // Longer than any run of backticks inside, so the block cannot end early.
    const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const language = dig(node, "attrs", "language");
    return `${fence}${isString(language) ? language : ""}\n${code}\n${fence}`;
  }
  if (type === "bullet_list" || type === "ordered_list" || type === "todo_list") {
    return kids
      .map((item, i) => {
        const mark = type === "ordered_list" ? `${i + 1}. ` : type === "todo_list" ? `- [${dig(item, "attrs", "done") ? "x" : " "}] ` : "* ";
        return mark + indent(blocks(asList(dig(item, "content")), "\n"), " ".repeat(mark.length));
      })
      .join("\n");
  }
  if (type === "blockquote") return blocks(kids).split("\n").map((l) => `> ${l}`).join("\n");
  if (type === "horizontal_rule") return "---";
  if (type === "paragraph" || type === "text" || type === "hard_break") return inline(node);
  // A kind this does not know: its text is still worth keeping.
  return kids.some((k) => dig(k, "type") === "text") ? inline(node) : blocks(kids);
}

const blocks = (nodes: unknown[], between = "\n\n"): string => nodes.map(block).filter(Boolean).join(between);

/** A tracker's rich text document (ProseMirror JSON) as markdown. */
export const docToMarkdown = (doc: unknown): string => blocks(asList(dig(doc, "content"))).trim();

/** A few words of the title for a branch or folder name. */
export function slugOf(title: string): string {
  const words = title
    .replace(/^\[[^\]]*\]\s*/, "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  let slug = "";
  for (const word of words.slice(0, 5)) {
    if (slug && slug.length + word.length + 1 > 40) break;
    slug += (slug ? "-" : "") + word;
  }
  return slug.slice(0, 40) || "work";
}

/** Fills {{ID}}, {{id}}, {{NUMBER}}, {{SLUG}}, {{URL}} and {{TITLE}}. */
export function fillComment(text: string, issue: { id: string; url: string; title: string }): string {
  const values: Record<string, string> = {
    ID: issue.id,
    id: issue.id.toLowerCase(),
    NUMBER: issue.id.replace(/^.*-/, ""),
    SLUG: slugOf(issue.title),
    URL: issue.url,
    TITLE: issue.title,
  };
  // One pass, so a title that holds "{{ID}}" is not filled again.
  return text.replace(/\{\{(\w+)\}\}/g, (all, key: string) => (Object.hasOwn(values, key) ? values[key] : all)).trim();
}

/** The same id for the same key and purpose, so a retry never posts twice. */
export function derivedId(key: string, purpose: string): string {
  const hex = createHash("sha256").update(`${key}\n${purpose}`).digest("hex");
  // Marked as a random (version 4) id, the only kind every tracker takes.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The labels a plan names, checked against the owner's groups: one from each.
 * Returns the names as the config spells them, or throws with what is wrong.
 */
export function pickLabels(groups: Record<string, string[]>, named: string[]): string[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const known = Object.values(groups).flat();
  const unknown = named.filter((n) => !known.some((k) => same(k, n)));
  if (unknown.length) throw new Error(`No such label: ${unknown.join(", ")}`);
  return Object.entries(groups).map(([group, options]) => {
    const picked = options.filter((o) => named.some((n) => same(n, o)));
    if (picked.length !== 1) throw new Error(`labels needs exactly one ${group} label: ${options.join(", ")}`);
    return picked[0];
  });
}
