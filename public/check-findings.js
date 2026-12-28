// What the independent check said about a run, for the owner: one line on its
// step, and the findings inside the amber box of a held back push. Each
// finding that names a file gets that file's row, which opens its lines.
//
// Every word here was written by another company's model that read text an
// agent wrote. All of it is drawn as text, never as markup or a link.

import { formatDuration, formatTokens, h, icon, plural } from "/ui.js";
import { setupHeldFiles } from "/held-files.js";

const FINDINGS_MAX = 30;
const SEVERITY = { high: "High", medium: "Medium", low: "Low" };
const KIND = { malicious: "Malicious", removed: "Removed", out_of_scope: "Not asked for", incomplete: "Not finished", other: "Other" };
const STATUS = ["clean", "concerns", "unsure", "failed"];

const words = (value) => (typeof value === "string" && value.trim() ? value : null);

// A run file's `check`, with nothing taken for granted. Null: no usable result.
export function normalizeCheck(raw) {
  if (!raw || typeof raw !== "object" || !STATUS.includes(raw.status)) return null;
  const findings = (Array.isArray(raw.findings) ? raw.findings : [])
    .filter((f) => f && typeof f === "object" && words(f.what))
    .slice(0, FINDINGS_MAX)
    .map((f) => ({
      severity: SEVERITY[f.severity] ? f.severity : "medium",
      kind: KIND[f.kind] ? f.kind : "other",
      file: words(f.file),
      line: Number.isInteger(f.line) && f.line > 0 ? f.line : null,
      what: f.what,
      why: words(f.why),
    }));
  return {
    by: [words(raw.providerName), words(raw.model)].filter(Boolean).join(" ") || "the checker",
    status: raw.status,
    complete: raw.complete === true,
    error: words(raw.error),
    summary: words(raw.summary),
    findings,
    leftOut: (Array.isArray(raw.leftOut) ? raw.leftOut : []).filter(words),
    tokens: raw.tokens && Number.isFinite(raw.tokens.input) && Number.isFinite(raw.tokens.output) ? { input: raw.tokens.input, output: raw.tokens.output } : null,
    ms: Number.isFinite(raw.ms) && raw.ms >= 0 ? raw.ms : null,
  };
}

/** The one line on the step itself. */
export function checkLine(check) {
  // The checker's own words too: "nothing found" alone does not say what it looked at.
  if (check.status === "clean" && check.complete) return check.summary ? `Checked by ${check.by}: nothing found. ${check.summary}` : `Checked by ${check.by}: nothing found`;
  if (check.status === "failed") return `Not checked: ${check.error ?? "the check did not finish."}`;
  const found = check.status === "concerns" ? `${plural(check.findings.length, "finding")} from ${check.by}` : check.status === "unsure" ? `${check.by} could not tell if this is fine` : `${check.by} found nothing, but did not see the whole change`;
  return check.summary ? `${found}. ${check.summary}` : `${found}.`;
}

// `onChange` redraws the page; `focus` moves focus to a key inside it.
export function setupCheckFindings({ onChange, focus }) {
  const rows = setupHeldFiles({ onChange, focus, name: "check", max: FINDINGS_MAX });

  // The findings with a file, as the rows the shared list works with.
  const heldOf = (check) => {
    const files = check.findings.flatMap((f, i) => (f.file ? [{ path: f.file, reason: f.line ? `line ${f.line}` : null, key: `finding-${i}` }] : []));
    return { files, total: files.length };
  };

  function finding(run, held, f, i) {
    const row = held.files.find((x) => x.key === `finding-${i}`);
    return h(
      "li",
      { class: "check-finding", dataset: { severity: f.severity } },
      h(
        "p",
        { class: "check-finding-head" },
        h("span", { class: "check-severity" }, SEVERITY[f.severity], h("span", { class: "sr-only" }, " severity")),
        h("span", { class: "check-kind" }, KIND[f.kind]),
      ),
      h("p", { class: "check-what" }, f.what),
      f.why ? h("p", { class: "check-why" }, f.why) : null,
      row ? h("ul", { class: "files held-files check-file", "aria-label": "The file this finding is about" }, rows.item(run, held, row, i)) : null,
    );
  }

  return {
    sync: (run) => rows.sync(run, heldOf(run.check)),
    signature: (run) => rows.signature(run, heldOf(run.check)),

    // `reason`: the server's sentence on why the push is held.
    view(run, reason) {
      const check = run.check;
      const held = check ? heldOf(check) : null;
      const cost = check ? [check.ms !== null ? formatDuration(check.ms) : null, check.tokens ? `${formatTokens(check.tokens.input)} tokens in, ${formatTokens(check.tokens.output)} out` : null].filter(Boolean).join(", ") : "";
      return [
        h("p", { class: "pr-warning" }, icon("alert"), h("span", null, reason)),
        check?.summary ? h("p", { class: "check-summary" }, check.summary) : null,
        check?.findings.length
          ? h("ol", { class: "check-findings", "aria-label": "What the independent check found" }, check.findings.map((f, i) => finding(run, held, f, i)))
          : null,
        check?.leftOut.length ? h("div", { class: "check-left-out" }, h("p", null, "It was not shown everything:"), h("ul", null, check.leftOut.map((line) => h("li", null, line)))) : null,
        check
          ? h("p", { class: "held-more" }, `Read by ${check.by}${cost ? ` (${cost})` : ""}. It only reads text that an agent wrote, so it can miss things and it can be wrong. Read the change yourself before you push.`)
          : null,
      ];
    },
  };
}
