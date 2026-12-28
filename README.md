# crewlead

**A team of Claude coding agents on your own computer, each one locked in a container.**

You describe a feature or pick an issue. A lead agent reads your code and shows you a plan. After one OK from you, agents plan it, build it, review it and try it out in a Docker sandbox. You read the report and decide if it becomes a pull request.

crewlead is self hosted and open source. Your code stays on your machine. There is no crewlead cloud.

Built on [Sandcastle](https://github.com/mattpocock/sandcastle) by Matt Pocock, which runs the agents in their Docker sandboxes.

![A run in crewlead: the steps on the left, the agent's changes on the right](docs/screenshots/run.png)

**An agent can not quietly change its own rules.** When a branch touches `CLAUDE.md`, CI, build files or lockfiles, crewlead does not push it. It stops, shows you the change and waits for you. More in [Security](#security).

![A pull request held back: the agent weakened a rule in CLAUDE.md, and the change is shown before you can push](docs/screenshots/held-back.png)

> Early work. Expect changes, and read [Security](#security) before you point it at a repo you care about.

## What you get

- **A lead you talk to.** One chat per feature. The lead asks what is open, shows a short plan and waits for one OK. It comes back only when it is stuck or finished.
- **A pipeline you can shape.** Plan, implement, review, walkthrough, report. Edit the steps, the model for each step and the instructions.
- **A real try out.** The walkthrough step starts your app in the sandbox and clicks through it in a browser. You get screenshots and a short video in the report.
- **You decide what ships.** Nothing is pushed without a passing walkthrough, and changes to CI, build files, lockfiles or agent instructions always need a second yes from you.
- **Mobile apps too.** A sandbox image with Flutter lets agents run `flutter analyze` and `flutter test`. One shared Android emulator, clean for every run and cut off from your computer, lets the walkthrough try the app (experimental).
- **A dashboard for your phone.** See runs, read reports and answer the lead from anywhere on your own private network.

## Screenshots

All from the demo (`npm run demo`), which uses invented data.

**Runs.** One run per issue: running, ready for a pull request, or waiting for you.

![The list of runs with their state](docs/screenshots/runs.png)

**Agents.** Who works on what right now, and which model each step uses.

![The agents of one run: planner, implementer, reviewer, walker](docs/screenshots/agents.png)

## How it works

```
You  ->  Lead (reads code, plans, asks)  ->  one OK from you
                                                |
              Sandbox: plan -> implement -> review -> walkthrough -> report
                                                |
                         You read the report  ->  pull request
```

Every run gets:

1. Its own copy of the repo (a fresh shallow clone, not your working folder).
2. Its own container and its own closed network, with its own database if your app needs one.
3. A report at the end: what changed, what was tested, what a human should still check.

## Security

Coding agents run commands. An agent that reads a poisoned issue, web page or package can be talked into doing the wrong thing. crewlead is built on the idea that **the agent is not trusted**, and that the container, not the prompt, has to hold.

**What a sandbox gets**

- A private clone of your repo at the base branch. One commit of history by default (`sandbox.cloneDepth`).
- The folders you list in the config, read only.
- A database of its own, if you turn that on. With `"sharedMongo": true` under `"services"` all runs use one Mongo instead, each with its own database name. That is lighter, but runs are then not walled off from each other's data.

**What a sandbox never gets**

- **Your git repo.** It works in its own clone. Your computer pulls out the one branch `agent/<id>` at the end, with checks. An agent can not touch your branches, your working folder or another run.
- **Your Claude token.** Claude calls go through a small gateway container that adds the token outside the sandbox. The sandbox holds a secret that works for that one run only.
- **The open internet.** The sandbox sits on a closed Docker network. Its only way out is the same gateway, which lets through the hosts you allow (the npm registry and pub.dev by default) and refuses private addresses. What was refused is logged. See [docs/egress.md](docs/egress.md).
- **Your GitHub login, tracker key, ssh keys or home folder.** Pushes and pull requests are done by your computer, never by the agent.
- **Root or extra rights.** The container runs as a normal user, with Linux capabilities dropped, no way to gain privileges, no Docker socket, and limits on memory, CPU, processes, time and disk. See [docs/limits.md](docs/limits.md).

**What your computer never does**

- It never runs code an agent wrote. App builds for the emulator happen in a throwaway container: the source goes in as one commit, only a checked APK comes out.
- It never trusts a git folder an agent wrote. Every git call on agent data ignores hooks, filters and config from the clone.
- It never pushes by itself when a branch touches CI, build files, lockfiles, scripts, tool config or agent instructions (`CLAUDE.md`, `.mcp.json`). If the base branch can not be checked, nothing is pushed.

**The dashboard**

- Listens on 127.0.0.1 only.
- Every page of data and every API route needs a paired browser. A local address alone opens nothing.
- Every change made through it is written to `audit.jsonl` in the data folder.

**Limits, said plainly**

- A container is not a virtual machine. A kernel or Docker bug can break it.
- The agent can read everything in the clone. Do not keep secrets in your repo: anything the agent can read, it could try to send to a host you allowed.
- Runs that use the browser or the phone keep an address of your computer on their network, for the test tools. Services on your computer that listen on all addresses can be reached from the sandbox of such a run. Bind them to 127.0.0.1 or add a firewall rule.
- The disk limit is a watcher that stops the run, not a hard quota.
- The agent phone is experimental and off by default. The app an agent wrote runs inside an Android emulator on your computer. That emulator gets a network of its own with no way to your computer's services, your LAN or the internet, and every run starts it from the same clean snapshot. It is still an emulator and not a second computer: a bug in it can break out. With `phone.unsafeShareHostNetwork` set, the app reaches everything your computer reaches. See [docs/phone.md](docs/phone.md).
- The independent check is another model reading text that an agent wrote. It can be fooled and it can be wrong. It lowers the risk, it does not replace your own look at the diff.
- Read the report and the diff before you merge.

Found a hole? See [Reporting a security problem](#reporting-a-security-problem).

## Requirements

- Linux
- Node 22.18 or newer
- Docker 28 or newer
- tmux
- The GitHub CLI, signed in (`gh auth login`)
- A Claude subscription token or an Anthropic API key
- A Linear API key, for filing and reading issues. Filed issues can get a template, status, assignee, cycle, labels and a first comment: see [docs/issues.md](docs/issues.md)

## Try the demo first

No Docker, no keys, invented data. Nothing is started.

```sh
git clone https://github.com/lbrt420/crewlead.git
cd crewlead
npm install
npm run demo
```

The demo prints a pairing link. Open it, and you are in.

## Install on your project

1. **Get the code.**

   ```sh
   git clone https://github.com/lbrt420/crewlead.git
   cd crewlead
   npm install
   ```

2. **Make your config.**

   ```sh
   mkdir -p ~/.config/crewlead
   cp example/config.json ~/.config/crewlead/config.json
   cp example/env.example ~/.config/crewlead/env
   cp example/sandbox.env.example ~/.config/crewlead/sandbox.env
   chmod 600 ~/.config/crewlead/env ~/.config/crewlead/sandbox.env
   ```

3. **Fill it in.**
   - `config.json`: the path to your repo, the base branch, your GitHub repo name, the install commands for the sandbox.
   - `env`: your Linear key. Read by your computer only.
   - `sandbox.env`: your Claude token (make one with `claude setup-token`) or an API key. It goes to the gateway, not to the agents. Set `sandbox.egress.credential` to `"oauth"` or `"apiKey"` to match.

4. **Build the sandbox image.**

   ```sh
   npm run image
   ```

   It has Node. For a Flutter project, or any other toolchain, see [Give the sandbox your toolchain](#give-the-sandbox-your-toolchain-optional).

5. **Start it.**

   ```sh
   npm start
   ```

6. **Pair your browser.** Run `npm run pair` and open the link it prints. Once per browser, good for 180 days.

Then start a chat and describe something small.

### Tell the agents how your project works (optional)

Put these next to `config.json`:

- `standards.md`: your code rules.
- `sandbox.md`: how to test and build.
- `walkthrough.md`: how to start the app.
- `lead.md`: how the lead should write to you.

The lead and the agents also read your `~/.claude/CLAUDE.md` and the project's `CLAUDE.md` or `AGENTS.md`. A chat keeps the rules it started with, so open a new one after you change them.

### Give the sandbox your toolchain (optional)

Agents can only run what is in the sandbox image, and the standard image has Node only. For a Flutter project:

```sh
npm run image:sandbox-flutter
```

Then set `"image": "crewlead-sandbox-flutter:local"` and `"install": ["flutter pub get"]` under `sandbox` in `config.json` (see `example/config.flutter.json`). The implement and review steps can now run `flutter analyze` and `flutter test` themselves. The image is pinned to one Flutter version. If your project uses another, pin yours as shown in the toolchains doc. It adds no emulator and no app build (for those see "The agent phone" below). Any other toolchain works the same way, with a Dockerfile of your own: [docs/toolchains.md](docs/toolchains.md).

### Let the sandbox reach more hosts (optional)

If your install needs a host that is not allowed, it fails with a clear 403 and a line in `<data folder>/egress/<run id>/log/denied.jsonl`. Add the host to `sandbox.egress.allow` in `config.json`. Details: [docs/egress.md](docs/egress.md).

### Use it from your phone (optional)

1. `tailscale serve --bg 4600`
2. In `~/.config/crewlead/env`, set `ALLOWED_LOGINS` to the Tailscale logins that may use it.
3. In `config.json`, set `"publicHost"` to your tailnet name (for example `my-pc.example.ts.net`).
4. `npm run pair` now prints a second link for the phone. In the home screen app, paste the link into the pairing screen.

`npm run pair -- --reset` makes a new token and unpairs every browser. Anyone who has the link controls the dashboard, so do not share it.

## From idea to pull request

You describe a feature to the lead. It reads the code, asks what is open and shows a plan. Then you choose:

- **OK, start the agents**: files the plan as an issue and starts.
- **Only file it**: files the issue. Start it later from the same chat.
- **Not this**: nothing is filed.

The plan card also shows which workflow the agents will follow. The lead suggests one, you can pick another.

Every run has a lead. Start one straight from an issue with **New run**. Talk to the lead in the **Lead** tab of the run or in **Chat**: it is the same conversation.

When a run ends and you want something different, tell the lead. It starts a new attempt on the same branch at the step that makes sense: only the walkthrough to try it again, Implement for a fix, Plan when the approach changes.

## The general chat and your computer

The lead of a general chat sees what runs on your computer (the Runners page) and can ask to stop some of it. It shows a card that names them, and nothing stops before you tap OK. Leads of feature chats and the agents can not ask.

## Workflows

Open **Pipeline**, then **Edit workflows**. A workflow is a list of steps, each with its own model and instructions. Two come with it:

- **Full feature**: plan, implement, review, walkthrough, report.
- **Quick fix**: implement, review.

Add, remove and reorder steps, or write your own ("Update the help pages"). Setup always runs first and the pull request comes last. When the walkthrough finds a problem, the work goes back to Implement as often as you allow. Without a passing walkthrough a pull request is never opened by itself.

A run keeps the workflow it started with, so editing one never changes a run. They are stored in `workflows.json` in the data folder.

## A second opinion from another model (optional)

Add the step "Independent check" to a workflow and a model from another provider (OpenAI, DeepSeek, Zhipu GLM, Gemini, Mistral, Kimi, OpenRouter, or your own server) reads each finished change before it is pushed. It looks for anything rogue, removed or skipped, with the issue as its yardstick. When it finds something, or cannot finish, the push is held and you see the findings on the Pull request step.

![The workflow editor with the Independent check step set to a DeepSeek model](docs/screenshots/independent-check.png)

Keys go in Settings, under "Checker models". A run with this step sends its diff and its issue text to the provider you pick. See [docs/checker.md](docs/checker.md) for what is sent, where keys live and what this step cannot do.

## The agent phone (experimental)

Off by default. With `phone` set in `config.json`, a walkthrough can try an Android app on an emulator on your computer. iOS is not supported.

- **One phone for the whole dashboard.** One run uses it at a time. A second run's walkthrough shows "Waiting for the phone (in use by ABC-12)" and waits its turn, up to `phone.waitMinutes`.
- **Clean for every run.** Each turn starts a new emulator from a saved clean snapshot and never saves. Apps, logins, files and port forwards of one run are gone for the next.
- **Cut off from your computer.** The emulator runs in a network namespace of its own. The app reaches the backend of its run and nothing else: no local ports, no dashboard, no LAN, no internet.
- **Yours after the run.** The phone stays on when the run ends, and the Live tab lets you tap, swipe and type on it from the dashboard. It goes off when the PR is merged, or gives way when another run waits and you are idle.
- **Built in a container.** The app is built from the agent's branch in a throwaway container, never on your computer itself.

Setup, in short:

1. Build the image that builds your app, once. Use the same Flutter version as your project, and the Android platform and NDK that this Flutter version asks for. If one is missing, the build downloads it again every time.

```sh
docker build -t crewlead-app-build:3.44.2 \
  --build-arg FLUTTER_VERSION=3.44.2 \
  --build-arg ANDROID_PLATFORM=android-36 \
  --build-arg ANDROID_BUILD_TOOLS=36.0.0 \
  --build-arg ANDROID_EXTRA_PACKAGES="ndk;28.2.13676358" \
  docker/app-build
```

   Then name it in `phone.buildImage`. Plain `npm run image:app-build` takes the newest stable Flutter and tags it `crewlead-app-build:local`.
2. In `config.json`:

```json
"phone": {
  "package": "com.example.app",
  "avd": "crewlead_phone",
  "buildImage": "crewlead-app-build:3.44.2",
  "buildFiles": [{ "host": "~/keys/app/.env.dev", "path": ".env.dev" }]
}
```

3. `npm run phone:prepare -- --from <a virtual device you have>` once. It makes the phone and its clean snapshot. A phone without one is refused.

- The app has no internet on the phone. Screens that need an outside service (maps, a hosted sign in, push) will not load in a walkthrough.
- `buildFiles`: files the app needs to build that are not in git. The agent's code can read them, so give it test values only.
- `buildCache`: `"issue"` (default) keeps downloaded packages in one Docker volume per issue, so a bad build can not spoil another issue. `"shared"` is faster and less separate. `"none"` downloads everything every time.
- The build fetches packages through a gateway of its own, limited to the hosts in `phone.buildAllow`.
- More keys: `appDir`, `buildCommands`, `apkPath`, `buildMinutes`, `buildMemory`, `buildCpus`, `maxApkMb`.

Everything else is in [docs/phone.md](docs/phone.md): the threat model, the line for the phone, what is and is not isolated, and what to do when the namespace can not be made.

## Reporting a security problem

Please do not open a public issue for a security hole. Use GitHub's private "Report a vulnerability" button on this repo.

## Contributing

Issues and pull requests are welcome. Run `npm test` and `npm run typecheck` before you open one.

## License

MIT. The bundled Plus Jakarta Sans font is under the SIL Open Font License.

## Thanks

crewlead is built on [Sandcastle](https://github.com/mattpocock/sandcastle) by Matt Pocock. Sandcastle creates the sandboxes, runs Claude in them and handles the branches. crewlead adds the lead, the pipeline, the dashboard and the security layers around it.
