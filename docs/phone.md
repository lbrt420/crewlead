# The agent phone

The walkthrough step can try an Android app on an emulator on your computer:
build the branch, install it, tap through it, take screenshots and a video.
It is **off by default** and experimental. iOS is not supported.

There is **one phone for the whole dashboard**. One run uses it at a time, the
others wait in line.

## What can go wrong, in plain words

The app on the phone is code an agent wrote. Treat it like the agent itself:
it may have been talked into anything by an issue, a web page or a package.
Three things follow.

1. **Building the app runs the agent's code** (Gradle scripts, pub packages,
   build hooks). So the build never happens on your computer itself. It
   happens in a throwaway container that gets the source as one commit and
   hands back one checked APK file.
2. **An emulator is a program on your computer.** With its normal network the
   app in it reaches everything your computer reaches: services on
   `localhost` (inside the emulator that is `10.0.2.2`), your LAN, your VPN,
   the internet. So the emulator runs in a network namespace that has none of
   that.
3. **The phone is shared.** What one run left on it (a login, a file, an
   installed app) must not be there for the next run. So no run ever gets a
   phone another run used: each one gets a new emulator process started from
   the same saved clean state, and that process ends with the run's turn.

## One time setup

You need the Android SDK with the emulator, a system image, and
[bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`, in every
distribution's packages, already there on most desktops).

1. **Build the image that builds apps.**

   ```sh
   npm run image:app-build
   ```

   About 4.7 GB. Pin your Flutter version with
   `-- --build-arg FLUTTER_VERSION=3.35.1`, or name your own image in
   `phone.buildImage`.

2. **Add the phone to `config.json`.**

   ```json
   "phone": {
     "package": "com.example.app",
     "avd": "crewlead_phone"
   }
   ```

3. **Prepare the phone.**

   ```sh
   npm run phone:prepare -- --from Medium_Phone_API_36
   ```

   `--from` names a virtual device you already have (see
   `emulator -list-avds`). crewlead makes a new device named by `phone.avd`
   with the same hardware and system image and **none of its data**, boots it
   cold, switches animations off, and saves the snapshot `crewlead_clean`.
   Then it starts the phone once the way a run does, to prove the snapshot
   loads. About one minute.

   Run it again after you update the emulator or the system image, or when a
   run says the baseline does not load. A device that crewlead did not prepare
   before is only wiped when you add `--reset`.

   Do not open this device in Android Studio. If you do, prepare it again.

4. **Check.** The Runners page shows "Agent phone: Free" and "Own network".
   If something is missing it says what.

A phone without a clean baseline is refused: the walkthrough then runs
without the phone and marks the app steps for you.

## The config block

```json
"phone": {
  "package": "com.example.app",
  "avd": "crewlead_phone",
  "waitMinutes": 30,
  "buildFiles": [{ "host": "~/keys/app/.env.dev", "path": ".env.dev" }]
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `package` | none, required | The app's Android package name. An APK with another name is not kept on the phone. |
| `avd` | `crewlead_phone` | The virtual device. Give crewlead its own. |
| `avdHome` | `~/.android/avd` | Where virtual devices live. |
| `sdk` | `~/Android/Sdk` | The Android SDK. |
| `port` | `5560` | The emulator's console port, an even number from 5554 to 5584. |
| `apiPort` | `4000` | The port the app calls on `localhost`. It ends at that port in the run's sandbox. |
| `gpu` | `host` | The emulator's `-gpu` mode. `swiftshader_indirect` on a computer without a usable GPU. Prepare again after you change it. |
| `waitMinutes` | `30` | How long a walkthrough waits in line for the phone. `0`: do not wait. |
| `bootSeconds` | `180` | How long the phone may take to start from its baseline. |
| `holdHours` | `12` | The longest the phone stays on for you after a run. `0`: it goes off with the walkthrough. |
| `idleMinutes` | `10` | With another run in line, your phone gives way after this long untouched. |
| `unsafeShareHostNetwork` | `false` | See "If the namespace can not be made". |

The build keys (`buildImage`, `buildFiles`, `buildCache`, `buildAllow`,
`buildNetwork`, `appDir`, `buildCommands`, `apkPath`, `buildMinutes`,
`buildMemory`, `buildCpus`, `maxApkMb`) are in the README and in
[egress.md](egress.md).

## The line for the phone

- A run asks for the phone when its walkthrough step starts, not earlier.
  Planning, coding and review of other runs are never held up by it.
- If the phone is in use, the step shows **"Waiting for the phone (in use by
  ABC-12)"** in the pipeline, in the activity feed and on the Live tab. The
  Runners page shows who has the phone and who is next.
- First come, first served.
- The wait is bounded by `phone.waitMinutes`. It happens **before the step's
  own clock starts**: waiting does not use up `sandbox.stepMinutes`, it does
  count against `sandbox.runMinutes`. When the wait is over without the phone,
  the walkthrough runs anyway, the build call tells the agent the phone was
  busy, and the app steps are marked for a human.
- A run gives the phone back when its walkthrough step ends, also when the
  work then goes back to Implement. The next walk waits in line again and
  gets a fresh phone.
- The phone comes back on every way out. Done, failed and stopped from the
  dashboard give it back themselves. A run process that is killed needs no
  cleanup: its place in the line belongs to a process that no longer exists,
  so the next run skips it, and the emulator was started so that it dies with
  the run process. A restart of the dashboard changes nothing, because the
  line belongs to the runs and not to the dashboard.

How the line works: each waiting run puts a numbered ticket file into
`<dataDir>/phone/queue`. The phone belongs to the lowest ticket whose process
is alive. A process is named by its pid and its start time, so a pid the
system hands out again is never taken for an old holder. There is no lock
file that somebody has to break.

## Use the phone yourself after a run

When a run ends with its phone still on (its last step with the phone was a
walkthrough), the phone is not given back. It stays on, together with the
run's sandbox and the backend in it, and the run's **Live** tab turns into
the phone: click to tap, drag to swipe, type on the picture or in the field,
and use the Back, Home, Enter and Delete buttons. It is the phone as the
agent left it, with the same login and the same data.

It goes off, and the sandbox with it, when:

- the pull request is merged or closed
- you start the run again (Request changes, Fix review comments)
- you press "Turn the phone off"
- another run waits in line and you have not touched the phone for
  `phone.idleMinutes`
- `phone.holdHours` are over

After that the only way back is a new walkthrough: the app needs the run's
backend, and that is gone with the sandbox.

What changes for safety while you hold it:

- The agents' secret for the bridge is dropped and the bridge answers nobody
  on the network any more. Whatever an agent left running in the sandbox can
  not watch the screen or type while you do.
- Your taps go from your paired browser to the dashboard, and from there
  over a unix socket in the data folder (owner only) to the run's bridge.
  The secret for it never leaves your computer.
- You get the same few commands an agent has. No shell, no install, no build.
- The sandbox, its database and its backend keep running and keep using
  memory until the phone goes off.

## Clean state for every run

Every turn with the phone starts a new emulator process with
`-snapshot crewlead_clean -force-snapshot-load -no-snapshot-save`:

- It loads the saved memory and disk state of the prepared phone, or it does
  not start at all. It never falls back to a normal boot.
- It never saves. Installed apps, app data, accounts, files on shared
  storage, port forwards and the clipboard of a run all live in that one
  process and its changes to the disk, and the next start loads the snapshot
  over them.
- After the start crewlead checks that the phone really is the baseline: a
  marker that only exists in the snapshot's memory, no app besides the ones
  the baseline had, no port forward. If one check fails, the run gets no
  phone.
- Your computer's clipboard and cameras are not passed into the phone.

Why this and not "uninstall and clear the app": cleaning by hand only removes
what somebody thought of. Loading a snapshot costs 5 to 12 seconds on a desktop with KVM, and
giving the phone back about 2. A cold boot with a wipe costs about 25
seconds plus settling time, and a snapshot
also brings back the same settled home screen every time.

## What the phone can reach

In the normal mode the emulator and its own adb server run inside a network
namespace made by bubblewrap, without root. That namespace has a loopback
interface and nothing else.

| From the app, or a shell in the phone | Normal mode | Unsafe mode |
| --- | --- | --- |
| The run's own backend (`localhost:<apiPort>`) | yes | yes |
| Services on your computer's `127.0.0.1` (through `10.0.2.2`) | no | **yes** |
| Services on your computer that listen on all addresses | no | **yes** |
| The dashboard on port 4600 | no | **yes** (it still wants a paired browser) |
| Other runs' backends and databases | no | no route by name, **yes** by address if they publish a port |
| Your LAN and VPN | no | **yes** |
| The internet | no | **yes** |
| The Docker socket | no | no (it is a file, and the phone has no file access to your computer) |

The one way out is a single `adb reverse`: the phone's `localhost:<apiPort>`
goes through adb to a unix socket, and from there the device bridge passes it
to that port in the run's sandbox. There is no other forward, and the bridge
has no command to add one.

In the normal mode **the app has no internet**. An app that needs a map
service or a login provider to start will show errors there. Mark those steps
for a human.

Inside the namespace the app can still reach the emulator's own console and
adb port on the namespace's loopback. The console wants a token from a file
in your home folder, which the phone can not read. adb wants your adb key.

### If the namespace can not be made

`npm run phone:prepare` and the Runners page tell you when bubblewrap is
missing or may not make a namespace. Fix it once, as root:

```sh
# Debian, Ubuntu
sudo apt install bubblewrap

# Only if it still says "setting up uid map: Permission denied" (an Ubuntu
# release that restricts user namespaces and ships no profile for bwrap):
sudo tee /etc/apparmor.d/bwrap <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

Check with:

```sh
bwrap --dev-bind / / --unshare-net -- ip -brief addr   # must list only "lo"
```

crewlead never runs anything as root and never changes your firewall.

If you can not or will not do that, there is a loudly named way around it:

```json
"phone": { "unsafeShareHostNetwork": true }
```

Then the emulator runs on your computer's own network, as in the right
column of the table. Code an agent wrote can call every service on your
computer, your LAN and the internet. Use it only on a machine where that is
acceptable, and prepare the phone again after you switch.

## What the agent can do with the phone

The sandbox never gets adb. It talks to a small HTTP server on your computer
(the device bridge) that listens on the run's own Docker network only, wants
a secret made for that run, and refuses callers from other networks. Its
whole list of commands:

- build the branch's last commit, install it and start it
- restart the app
- tap, swipe, type text, press one of six keys
- read the screen (a screenshot, or the labels on it)
- save a screenshot into the run's report folder
- start and stop the screen recording, add a line for the voice over

Coordinates are numbers on the screen. Typed text is cut down to letters,
digits and a few signs. There is no command that takes a shell line, a path,
a port, a package name or an APK. The only APK that is ever installed is the
one the build container made in this turn, and only if it carries the
configured package name.

## What is not covered

- The emulator and the build container are not virtual machines of their
  own. A bug in the emulator (QEMU), in Docker or in the kernel can break
  out. The app runs inside Android inside the emulator, so that is two walls,
  but walls with a history of holes.
- The emulator process itself runs as you, with your files. Only its network
  is cut. It runs Google's code, not the agent's.
- The build can send your source to any host on `phone.buildAllow`, and some
  of those take uploads from anyone (`github.com`,
  `storage.googleapis.com`). See [egress.md](egress.md).
- The files in `buildFiles` are readable by the agent's build code. Test
  values only.
- The screen recording is a file the phone wrote. It is passed to ffmpeg on
  your computer to make the walkthrough video.
- Everything on the phone's screen is the agent's to draw. A screenshot in a
  report proves what the app showed, not that the app is honest.
- One phone means one walkthrough with an app at a time. Long walks make
  other runs wait or go on without the phone.
- iOS is not supported.
