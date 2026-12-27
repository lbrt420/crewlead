// Reading what a review bot wrote. Pure, so it can be tested without GitHub.

const MAX_COMMENT = 3000;

// CodeRabbit writes HTML around its text; the agent needs the words, and the
// "Prompt for AI agents" block inside <details> is the most useful part.
// The tag name must end there: `Promise<any>` in a finding is code, not a tag.
function strip(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<picture>[\s\S]*?<\/picture>/g, "")
    .replace(/<img[^>]*>/g, "")
    .replace(/<\/?(details|summary|blockquote|sub|sup|p|br|div|span|b|strong|em|i|dl|dd|dt|a)(?=[\s/>])[^>]*>/g, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const clean = (body: string): string => strip(body).slice(0, MAX_COMMENT);

// Where the findings end in a review's own text: the bot's ready made prompt
// repeats them, and the run details after it are noise for an agent.
const TAIL = /^\s*(Prompt (to fix|for)\b.*|Review info|Run configuration)\s*$/im;
const FINDINGS_HEADING = /^#{1,6}\s+.*\bfindings?\b.*$/im;

/**
 * A finding the bot put into the text of its review and not on a line of
 * code. Null when the text has none: most review texts are only a summary,
 * and a summary must not become a task for the agents.
 */
export function summaryFinding(body: string): string | null {
  // The whole text is searched: a finding far down must not be missed.
  const text = strip(body);
  const start = text.search(FINDINGS_HEADING);
  if (start < 0) return null;
  const rest = text.slice(start);
  const end = rest.search(TAIL);
  const found = (end < 0 ? rest : rest.slice(0, end)).replace(/^\s*-{3,}\s*$/gm, "").trim();
  // A heading with nothing under it is not a finding.
  return found.split("\n").filter((l) => l.trim()).length > 1 ? found.slice(0, MAX_COMMENT) : null;
}

const STUCK_AFTER_MS = 60 * 60 * 1000;

/** Whole hours a check has been running, once that is long enough to look stuck. */
export function stuckHours(startedAt: string | null, now: number): number | null {
  const at = startedAt ? Date.parse(startedAt) : NaN;
  // GitHub gives year 1 for a check that has no start time yet.
  if (!Number.isFinite(at) || at < Date.parse("2000-01-01")) return null;
  const ms = now - at;
  return ms >= STUCK_AFTER_MS ? Math.floor(ms / 3_600_000) : null;
}
