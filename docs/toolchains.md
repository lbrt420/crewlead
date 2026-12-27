# Give the sandbox your project's toolchain

The standard sandbox image (`npm run image`) has Node, git and Claude Code.
An agent can only run what is in its image: the sandbox has no open internet,
so it cannot download an SDK during a run. If your project is built with
something else, you make an image that adds it, once, and name it in the
config. Then the implement and review steps run your analyzer and your tests
themselves.

Flutter is the worked example here, and it ships with crewlead. Other
toolchains follow the same three steps.

## Flutter

1. **Build the image.** After `npm run image`:

   ```sh
   npm run image:sandbox-flutter
   ```

   It builds `crewlead-sandbox-flutter:local` from
   `docker/sandbox-flutter/Dockerfile`, on top of `crewlead:local`. If your
   sandbox image has another name, add
   `-- --build-arg BASE_IMAGE=<your image>`.

2. **Name it in `config.json`**, with the install command and the package
   host. A whole file is in `example/config.flutter.json`.

   ```json
   "sandbox": {
     "image": "crewlead-sandbox-flutter:local",
     "install": ["flutter pub get"],
     "egress": { "allow": ["pub.dev"] }
   }
   ```

   - `install` runs in the repo's folder when the sandbox starts, before the
     first step. If the Flutter app is in a subfolder, write
     `"cd app && flutter pub get"`.
   - `pub.dev` is on the default allow list, so you can leave `egress` out.
     Remember that your own list replaces the default: a repo that also has a
     Node part needs `"registry.npmjs.org"` next to `"pub.dev"`.

3. **Tell the agents your commands** in `sandbox.md` next to `config.json`,
   for example:

   ```md
   - Analyze: `flutter analyze`
   - Tests: `flutter test test/<the files you touched>`
   - Format: `dart format .`
   ```

   If that file still says the sandbox has no Flutter, remove that line. The
   agents also see a list of the tools that are really installed, looked up
   in the sandbox at the start of each step, and are told to trust it.

It applies to runs started after the change.

### What is in the image

- Flutter in `/opt/flutter`, owned by root. The agent can read and run it,
  not change it: an agent that could edit the tools could make its own checks
  pass. The one writable file is the empty lock file Flutter opens on start.
- The Dart SDK and the engine's test binaries, which is what `flutter
  analyze`, `flutter test` and `dart format` need. No Android SDK, no Java,
  no iOS, web or desktop artifacts.
- Packages go to `/home/agent/.pub-cache` (`PUB_CACHE`). That is inside the
  container and outside the repo: it never ends up in a commit, it counts
  toward the run's disk limit and it is gone with the container. The packages
  of a new Flutter app are already there, so a first `flutter pub get`
  fetches only what your project adds.
- Flutter's and Dart's telemetry are switched off.

Size on a test build: about 1.9 GB on top of the standard image (4.0 GB
against 2.1 GB on disk). The build took about two minutes on a fast line.
Most of it is the Dart SDK.

### The version

The Dockerfile pins a Flutter version and the commit its tag points at, and
the build stops if the two do not match. Use the version your project uses:

```sh
git ls-remote https://github.com/flutter/flutter.git 3.50.4
npm run image:sandbox-flutter -- \
  --build-arg FLUTTER_VERSION=3.50.4 \
  --build-arg FLUTTER_COMMIT=<the commit that command printed>
```

Run it again whenever your project moves to a new Flutter version. Runs that
are going keep the image they started with.

The image that builds the app for the agent phone (`docker/app-build`) has its
own `FLUTTER_VERSION`. Keep the two the same.

### The hosts

With the SDK in the image, `flutter pub get` needs one host: **`pub.dev`**. It
serves the package list and the package files. This was measured, not
guessed: a run with only `pub.dev` allowed fetched a package, and the denied
log stayed empty.

Where the facts come from:

- pub reads the proxy from `https_proxy` and `http_proxy`
  ([dart.dev, pub troubleshooting](https://dart.dev/tools/pub/troubleshoot)).
  The sandbox sets both spellings. The proxy passes the TLS connection
  through untouched, so no extra certificate is needed.
- Flutter's own network check (`flutter doctor`, in
  [`http_host_validator.dart`](https://github.com/flutter/flutter/blob/master/packages/flutter_tools/lib/src/http_host_validator.dart))
  names `pub.dev` and `storage.googleapis.com`, plus `maven.google.com`,
  `github.com` and `cocoapods.org` for Android and Apple builds.
  `storage.googleapis.com` is where the SDK's own files come from. They are
  in the image, so the sandbox does not need that host.

You need more only in these cases:

| Your project has | Add to `sandbox.egress.allow` |
| --- | --- |
| A private package server (`PUB_HOSTED_URL`, or `hosted:` in `pubspec.yaml`) | That server's host |
| A package from git (`git:` in `pubspec.yaml`) | The git host, for example `github.com` |
| Tests that need web or desktop artifacts | Nothing. Add `flutter precache --web` (or `--linux`) to the image instead |

Think twice about `github.com` and `storage.googleapis.com`. Anyone can
upload to them, so an allowed sandbox can send your code there. See
[egress.md](egress.md).

When something is refused, the command fails with a 403 and the host is in
`<dataDir>/egress/<run id>/log/denied.jsonl`.

### What this does not give you

- No emulator, no device and no screenshots of the app. That is the
  [agent phone](../README.md#the-agent-phone-experimental).
- No APK or iOS build. `flutter build apk` fails in the sandbox: there is no
  Android SDK and no way to fetch one. The agent phone builds the app in its
  own container, with its own allow list.
- No integration tests that need a device (`integration_test`). Unit and
  widget tests run.
- No `flutter upgrade` and no channel switch. The SDK is read only and pinned.

## Another toolchain

Write a Dockerfile of your own. The rules that make it fit the sandbox:

```dockerfile
ARG BASE_IMAGE=crewlead:local
FROM ${BASE_IMAGE}

USER root
# Install a pinned version, and check what you downloaded.
RUN curl -fsSL -o /tmp/go.tgz https://go.dev/dl/go1.25.0.linux-amd64.tar.gz \
  && echo "<sha256 from the download page>  /tmp/go.tgz" | sha256sum -c - \
  && tar -C /opt -xzf /tmp/go.tgz \
  && rm /tmp/go.tgz
ENV PATH="/opt/go/bin:${PATH}"

# Always end as the agent.
USER agent
```

```sh
docker build -t my-sandbox:local path/to/folder
```

- **Start from the sandbox image.** crewlead and Sandcastle rely on what is
  in it: the `agent` user with your user id, the home `/home/agent`, Claude
  Code, git, and `sleep infinity` as the entrypoint. Do not change those.
- **Install as root, outside `/home/agent/workspace`,** and leave the files
  owned by root. The repo is mounted over the workspace folder, and tools the
  agent cannot write are tools it cannot quietly change.
- **End with `USER agent`.** The sandbox runs as a normal user with every
  Linux capability dropped and no way to gain rights. `sudo`, `apt-get` and
  setuid programs do not work in a run, so everything that needs root has to
  happen in the Dockerfile.
- **Put caches in the agent's home** (`/home/agent/...`), with the tool's own
  variable (`PUB_CACHE`, `GOMODCACHE`, `CARGO_HOME`). The home and `/tmp` are
  writable, are counted by the disk limit and go with the container.
- **Download during the build, not during a run.** The build has normal
  internet. A run reaches only the hosts in `sandbox.egress.allow`, so list
  the package hosts your install command needs and nothing wider. The quick
  way to find them: start a run, and read which hosts it was refused in
  `denied.jsonl`. Tools that run on Java ignore `HTTPS_PROXY` and need the
  proxy as JVM options.
- **Pin versions and check them** (a checksum, or a commit as the Flutter
  image does). The image is what every run trusts.
- **Try one command the way a run does** before you start an agent:

  ```sh
  docker run --rm --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint sh my-sandbox:local -c 'id && go version'
  ```

Then set `sandbox.image`, put the install command in `sandbox.install`, and
write the check commands into `sandbox.md`. The tools the agents are told
about are looked up by name in the sandbox (`node`, `python3`, `go`, `cargo`,
`java`, `dotnet`, `flutter` and more, see the top of
`prompts/implement-prompt.md`). For a tool that is not on that list, name it
in `sandbox.md`.
