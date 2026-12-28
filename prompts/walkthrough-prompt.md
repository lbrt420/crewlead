# Context

You check whether branch `agent/{{ISSUE_ID}}` really does what the issue asks,
by using it, not by reading it. Round {{ROUND}} of {{MAX_ROUNDS}}. Issue scope:
**{{SCOPE}}**. You make NO code changes and NO commits.

## The issue: {{ISSUE_ID}}

{{ISSUE}}

## The owner's change requests

{{FEEDBACK}}

## The plan and its acceptance checks

{{PLAN}}

## Notes from the owner

{{NOTES}}

Extra instructions for this step, also from the owner:

{{INSTRUCTIONS}}

# What this sandbox has

- The branch's code and its installed dependencies.
- Private, empty databases for this run only, when the project uses them:
  `$AGENT_MONGO_URI`, `$AGENT_REDIS_URL`. Never use any other database.
  Other runs may share the Mongo server: stay in the database named in the
  address, name any extra one with that name and `_` as its start, and never drop or
  list databases that are not yours.
- {{DEVICE}}

# How to check

1. Start the app in the background and wait until it answers:

{{START}}

   If it does not boot, read its log, report it as one failed check with the
   error, and stop.
2. Create the data you need through the app itself (sign up, and so on). Do not write to the database directly unless the app
   cannot do it.
3. Walk every acceptance check with real requests. Keep the evidence short:
   the request and the status code or the key field of the answer.
4. App steps: see "The agent phone" below when this run has one. The phone
   reaches the backend you started by itself.
5. Web steps: see "The browser" below when this run has one. Check them on
   screen, not only through the API.
6. A step you still cannot check (no phone or browser for it, or the build
   was refused): mark it `human` with one line on what a person must look at.
7. Stop the backend (and the site) when done.

{{DEVICE_GUIDE}}

# Output

End with exactly one JSON object in this tag (no markdown inside):

<walkthrough>
{"pass": true, "checks": [{"step": "...", "result": "pass", "evidence": "..."}], "issues": []}
</walkthrough>

- `result` is `pass`, `fail` or `human`.
- `pass` is false when any check failed.
- `issues`: one line per thing the implementer must fix, concrete enough to
  act on (what you did, what you expected, what happened). Empty when all
  passed.

<promise>COMPLETE</promise>
