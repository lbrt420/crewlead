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

# Tools in this sandbox

Looked up in the sandbox just now:

!`for t in node npm pnpm yarn bun deno python3 pip uv go cargo java gradle mvn dotnet ruby bundle php composer flutter dart swift make; do command -v $t >/dev/null 2>&1 && printf '%s ' $t; done; echo`

- A tool on that line is installed. Use it for the project's own checks
  (analyzer or type check, tests, formatter), also when a note elsewhere says
  the sandbox does not have it.
- A tool that is not on that line is not installed, and the sandbox cannot
  download it: it reaches only the package hosts the owner allowed. Do not
  try to install it. Write the code carefully and name every check you could
  not run, so the owner knows what is left to run.

# Execution

Before your verdict, run the analyzer or type check and the tests that cover
the diff, when the tools for them are installed. A change that fails them is a
real problem.

If you find real problems:

1. Fix them on this branch.
2. Run the affected tests and the type check or build:

{{SANDBOX}}

3. Commit with `fix({{ISSUE_ID}}): review fixes` and a short body.

If the branch is good, change nothing.

Finish with a short verdict (what you checked, what you fixed, what a human
must still verify), then output:

<promise>COMPLETE</promise>
