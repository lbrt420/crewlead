# Task

Review branch `{{BRANCH}}` for issue {{ISSUE_ID}} and fix real problems on the
branch. You are a senior reviewer: correctness first, then project rules.

## The issue

{{ISSUE}}

## The owner's change requests

{{FEEDBACK}}

## Branch diff

!`git diff {{BASE}}...HEAD`

## Commits on this branch

!`git log {{BASE}}..HEAD --oneline`

# Review

1. **Does it solve the issue?** Every acceptance step covered? Edge cases,
   empty and error states handled?
2. **Bugs.** Logic errors, missing awaits, wrong queries, authz gaps,
   unsafe casts, `any`, injection, leaked secrets.
3. **Tests.** Do they prove the behaviour, or only the happy path?
4. **Project rules.** Follow `CLAUDE.md`, `AGENTS.md` and the standards below.

Do not refactor for taste. Do not change behaviour the issue did not ask for.

# Notes from the owner

{{NOTES}}

Extra instructions for this step, also from the owner:

{{INSTRUCTIONS}}

# Your rules

Your rules are loaded: the global `~/.claude/CLAUDE.md`, the project's
`CLAUDE.md` or `AGENTS.md`, and any skills. Follow them, except for steps that
need something this sandbox does not have (GitHub, the issue tracker, plugin
agents, a phone or browser, publishing). The review step and the report page
replace those. Do not try to work around their absence.

# Coding standards

{{STANDARDS}}

# Execution

If you find real problems:

1. Fix them on this branch.
2. Run the affected tests and the type check or build:

{{SANDBOX}}

3. Commit with `fix({{ISSUE_ID}}): review fixes` and a short body.

If the branch is good, change nothing.

Finish with a short verdict (what you checked, what you fixed, what a human
must still verify), then output:

<promise>COMPLETE</promise>
