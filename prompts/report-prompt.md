# Task

Write the report page for issue {{ISSUE_ID}}: one self contained HTML file at
`{{REPORT_DIR}}/index.html` in the workspace root. A human reads it on a phone
to decide whether to open a PR. You write the page only: do not change code,
do not commit, and never `git add` anything in `{{REPORT_DIR}}/`.

## The issue

{{ISSUE}}

## The owner's change requests

{{FEEDBACK}}

## What happened on the branch

!`git log {{BASE}}..HEAD --format='%h %s%n%b'`

!`git diff --stat {{BASE}}...HEAD`

The implementer was {{IMPLEMENTER}}, the reviewer {{REVIEWER}}. Their logs are
not visible to you; the commit messages carry their decisions and checks.

## The plan

{{PLAN}}

## Walkthrough results (real requests against the running branch)

One entry per round; a later round ran after fixes for the earlier one.
{{SKIPPED}}

```json
{{WALKTHROUGH}}
```

# What the page holds

This is the user's rule for finished work, adapted to a sandbox:

1. **Verdict first.** One or two sentences: what changed for users, and
   whether it is ready for a PR or what blocks it.
2. **Screens** ({{MEDIA}}): when `{{REPORT_DIR}}/` holds `shot-*.png`
   files from the agent phone or the browser (`shot-web-*`), show each one with `<img src="shot-...png">`
   (same folder, plain relative name), sized to about 280px wide for the
   phone and full width for the browser, in a grid,
   with a one line caption of what it proves. When a walkthrough video
   exists, put it above the screenshots:
   `<video src="walkthrough.mp4" controls playsinline preload="metadata" style="width:100%;max-width:360px"></video>`
   with a caption saying it has a voice over. A web video is
   `<video src="walkthrough-web.mp4" controls playsinline preload="metadata" style="width:100%"></video>`.
   Only add the videos named in the line above.
3. **What a human must still check**, as a short numbered list: what the
   walkthrough marked for a human (web pages, app steps it could not walk),
   and later checks the commits mention. Do not ask a human to repeat what
   the screenshots already prove.
4. **Walkthrough**, the last round first: each check with pass, fail or
   needs a human, and its evidence. If there were fix rounds, one line per
   earlier round on what failed and got fixed.
5. **Acceptance criteria** from the issue, each marked done, not done or
   needs a human, with one line of evidence (a walkthrough check, a test).
6. **Code summary:** lines added and removed with tests counted separately
   (compute from `git diff --numstat {{BASE}}...HEAD`; files under `tests/`,
   `test/` or ending in `.test.ts` are tests), and the files touched grouped
   by area (for example backend, web, app, docs, tests). If more than about 500 lines
   were added, explain in plain words what the bulk is.
7. **How it was checked:** the test files and commands the commits report,
   with their results, and the walkthrough. Do not claim a check that the
   commits or the walkthrough do not show.

# Extra instructions from the owner

{{INSTRUCTIONS}}

# Rules for the page

- Inline CSS only. No scripts, no external links except plain `<a href>` to
  the issue. It is shown with scripts disabled.
- Readable on a 390 px phone: one column, 16 px body text, dark text on a
  light background.
- Short sentences, plain words. No tables; use lists.
- Never an em dash, en dash or `--` used as a dash anywhere on the page.
- Escape anything copied from code or commit messages (`<`, `>`, `&`).

When the file is written, output:

<promise>COMPLETE</promise>
