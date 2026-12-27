import test from "node:test";
import assert from "node:assert/strict";
import { stuckHours, summaryFinding } from "../src/lib/review-text.mts";

const WITH_FINDING = `<!-- generated -->
## Review comments
<details>
<summary>Architecture Findings</summary>

#### Architecture Findings
&nbsp;&nbsp; · Old codes can no longer be revoked.
The backend keeps accepting old codes but has no way to cancel one.

---

<details>
<summary>Prompt to fix issues</summary>

\`\`\`
Architecture findings:
- major: Old codes can no longer be revoked.
\`\`\`
</details>
<details>
<summary>Review info</summary>
Files selected for processing: 58
</details>`;

test("a finding in the review text is found, without the prompt copy and the run details", () => {
  const found = summaryFinding(WITH_FINDING);
  assert.match(found, /Old codes can no longer be revoked/);
  assert.match(found, /no way to cancel one/);
  assert.doesNotMatch(found, /Prompt to fix/);
  assert.doesNotMatch(found, /Files selected/);
  assert.doesNotMatch(found, /<|&nbsp;/);
});

test("a plain summary is not a finding", () => {
  assert.equal(summaryFinding("**Actionable comments posted: 0**\n\n<details><summary>Review info</summary>Files: 3</details>"), null);
  assert.equal(summaryFinding(""), null);
});

test("a findings heading with nothing under it is not a finding", () => {
  assert.equal(summaryFinding("#### Architecture Findings\n\n<details><summary>Review info</summary>x</details>"), null);
});

test("a check looks stuck after an hour, in whole hours", () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  assert.equal(stuckHours("2026-01-02T11:30:00Z", now), null);
  assert.equal(stuckHours("2026-01-02T10:59:00Z", now), 1);
  assert.equal(stuckHours("2026-01-01T12:00:00Z", now), 24);
});

test("a check without a real start time never looks stuck", () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  assert.equal(stuckHours(null, now), null);
  assert.equal(stuckHours("0001-01-01T00:00:00Z", now), null);
  assert.equal(stuckHours("nonsense", now), null);
});

test("a finding far down a long review text is still found", () => {
  const found = summaryFinding(`${"Walkthrough line.\n".repeat(400)}#### Security Findings\nA real problem.\nMore about it.`);
  assert.match(found, /A real problem/);
});

test("code in angle brackets is kept", () => {
  const found = summaryFinding("#### Findings\nReturn `Promise<any>` and `List<int>` here.\n<b>Bold</b> text.");
  assert.match(found, /Promise<any>/);
  assert.match(found, /List<int>/);
  assert.doesNotMatch(found, /<b>/);
});
