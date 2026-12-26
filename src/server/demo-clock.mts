// The demo's sample files carry fixed dates, so a fresh demo would read
// "345d ago" everywhere. Every date they hold moves by one offset as it is
// served: the newest becomes a few minutes old and the gaps between them
// stay. The files on disk are never rewritten.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ISO_DATE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const SAMPLE_FILE = /\.(json|jsonl|log)$/;

/** How old the newest sample date is when the demo starts. */
export const NEWEST_AGE_MS = 3 * 60_000;

/** The latest date written anywhere in these texts, null when they hold none. */
export function newestDate(texts: string[]): number | null {
  let newest: number | null = null;
  for (const text of texts) {
    for (const [iso] of text.matchAll(ISO_DATE)) {
      const at = Date.parse(iso);
      if (!Number.isNaN(at) && (newest === null || at > newest)) newest = at;
    }
  }
  return newest;
}

/** A copy with every date moved, in strings at any depth. */
export function shiftDates<T>(value: T, offsetMs: number): T;
export function shiftDates(value: unknown, offsetMs: number): unknown {
  if (typeof value === "string") {
    return value.replace(ISO_DATE, (iso) => {
      const at = Date.parse(iso);
      return Number.isNaN(at) ? iso : new Date(at + offsetMs).toISOString();
    });
  }
  if (Array.isArray(value)) return value.map((v) => shiftDates(v, offsetMs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shiftDates(v, offsetMs)]));
  return value;
}

function sampleTexts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sampleTexts(full);
    return SAMPLE_FILE.test(entry.name) ? [readFileSync(full, "utf8")] : [];
  });
}

/**
 * The shift for everything read from the sample folder. The offset is fixed
 * at start, so the dates then age like real ones.
 */
export function demoClock(dir: string, now: number = Date.now()): <T>(value: T) => T {
  const newest = newestDate(sampleTexts(dir));
  const offset = newest === null ? 0 : now - NEWEST_AGE_MS - newest;
  return (value) => shiftDates(value, offset);
}
