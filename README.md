# crewlead

A dashboard for coding agents. Pick an issue, and agents plan it, build it,
review it and try it out in a Docker sandbox. You read the report and decide
whether it becomes a pull request.

Early work: expect changes.

## Try it

```sh
npm install
npm run demo
```

Open http://127.0.0.1:4600. The demo uses invented data and starts nothing.

## Use it on your project

You need Linux, Node 22, Docker, tmux, the GitHub CLI (signed in), a Linear API
key and a Claude subscription.

1. `mkdir -p ~/.config/crewlead && cp example/config.json ~/.config/crewlead/`
   and fill it in.
2. Copy `example/env.example` to `~/.config/crewlead/env` and
   `example/sandbox.env.example` to `~/.config/crewlead/sandbox.env`, fill them
   in, then `chmod 600` both.
3. Optional: add `standards.md` (your code rules), `sandbox.md` (test and build
   commands), `walkthrough.md` (how to start the app) and `lead.md` (how the
   lead should write to you) next to them. The lead and the agents also read
   your `~/.claude/CLAUDE.md` and the project's `CLAUDE.md` or `AGENTS.md`. A
   chat keeps the rules it started with, so open a new one after changing them.
4. `npm run image`, then `npm start`.

## From idea to pull request

You describe a feature to the lead. It reads the code, asks what is open and
shows a plan. Then you choose:

- **OK, start the agents**: files the plan as a Linear issue and starts.
- **Only file it**: files the issue. Start it later from the same chat.
- **Not this**: nothing is filed.

The plan card also shows which workflow the agents will follow. The lead
suggests one, you can pick another.

## The general chat and your computer

The lead of a general chat sees what runs on your computer (the Runners page)
and can ask to stop some of it. It shows a card that names them, and nothing
stops before you tap OK. Leads of feature chats and the agents can not ask.

## Workflows

Open **Pipeline**, then **Edit workflows**. A workflow is a list of steps, each
with its own model and instructions. Two come with it:

- **Full feature**: plan, implement, review, walkthrough, report.
- **Quick fix**: implement, review.

Add, remove and reorder steps, or write your own ("Update the help pages").
Setup always runs first and the pull request comes last. When the walkthrough
finds a problem, the work goes back to Implement as often as you allow. Without
a passing walkthrough a pull request is never opened by itself.

A run keeps the workflow it started with, so editing one never changes a run.
They are stored in `workflows.json` in the data folder.

## Safety

- A sandbox gets the repo, your Claude token and the folders you mount. It
  never gets the tracker key or your GitHub login. It does have internet access.
- The server listens on 127.0.0.1 only. To reach it from a phone, put
  `tailscale serve` in front and set `ALLOWED_LOGINS`.
- Branches that touch CI or build files are never pushed without a second yes.

## License

MIT. The bundled Plus Jakarta Sans font is under the SIL Open Font License.
Built on [Sandcastle](https://github.com/mattpocock/sandcastle).
