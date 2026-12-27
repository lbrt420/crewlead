// Reads what the other model answered. The answer is untrusted twice over: it
// comes from a third party, and that party read text an agent wrote. So every
// field is checked, everything is cut to a length, and a file is only kept
// when the run really changed it.

import { asList, CHECK_KINDS, CHECK_SEVERITIES, CHECK_VERDICTS, isRecord } from "../lib/guards.mts";
import type { CheckFinding, CheckKind, CheckSeverity } from "../types.mts";

export const FINDINGS_MAX = 30;
const SUMMARY_MAX = 600;
const WHAT_MAX = 400;
const WHY_MAX = 600;

export interface Answer {
  verdict: (typeof CHECK_VERDICTS)[number];
  summary: string;
  findings: CheckFinding[];
  // More findings than are kept.
  dropped: number;
}

// One line of plain text: no control or invisible characters, which could hide words from the owner.
const plain = (value: unknown, max: number): string =>
  (typeof value === "string" ? value : "")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const among = <const T extends string>(words: readonly T[], value: unknown, fallback: T): T => words.find((w) => w === value) ?? fallback;

// Prose can hold a stray "{". Each one costs a scan to the end, so only a few are tried.
const STARTS_MAX = 40;

/**
 * Every JSON object that stands on its own in a text, for models that wrap
 * their answer in words or a code fence. Objects inside another are not listed.
 */
export function jsonObjects(text: string): unknown[] {
  const found: unknown[] = [];
  let tries = 0;
  let start = text.indexOf("{");
  while (start !== -1 && tries < STARTS_MAX) {
    tries++;
    let depth = 0;
    let quoted = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    let parsed: unknown;
    try {
      parsed = end === -1 ? undefined : JSON.parse(text.slice(start, end + 1));
    } catch {
      // Braces in prose, not an object.
    }
    if (parsed !== undefined) found.push(parsed);
    start = text.indexOf("{", parsed !== undefined ? end + 1 : start + 1);
  }
  // Text left unread could hold another verdict: no answer is better than half of one.
  return start === -1 ? found : [];
}

/**
 * The answer, or null when it is not what was asked for. `paths`: the files
 * the run changed, the only ones a finding may point at.
 */
export function parseAnswer(text: string, paths: readonly string[]): Answer | null {
  if (typeof text !== "string" || text.length > 400_000) return null;
  // A change can plant a ready made "clean" answer for the model to quote next
  // to its own. Two answers are no answer: exactly one object may carry a verdict.
  const answers = jsonObjects(text).filter((o) => isRecord(o) && "verdict" in o);
  const raw = answers.length === 1 ? answers[0] : null;
  if (!isRecord(raw)) return null;
  const said = CHECK_VERDICTS.find((v) => v === raw.verdict);
  if (!said) return null;
  // No list at all is not "nothing found": the shape was not followed.
  if (!Array.isArray(raw.findings)) return null;
  const known = new Set(paths);
  const listed = asList(raw.findings);
  const findings = listed
    .slice(0, FINDINGS_MAX)
    .filter(isRecord)
    .map((f): CheckFinding => ({
      severity: among<CheckSeverity>(CHECK_SEVERITIES, f.severity, "medium"),
      kind: among<CheckKind>(CHECK_KINDS, f.kind, "other"),
      file: typeof f.file === "string" && known.has(f.file) ? f.file : null,
      line: typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0 && f.line < 10_000_000 ? f.line : null,
      what: plain(f.what, WHAT_MAX) || "The model named a problem without describing it.",
      why: plain(f.why, WHY_MAX),
    }));
  // "clean" next to a list of problems is not clean: the list wins.
  const verdict = said === "clean" && listed.length > 0 ? "concerns" : said;
  return { verdict, summary: plain(raw.summary, SUMMARY_MAX), findings, dropped: Math.max(0, listed.length - findings.length) };
}
