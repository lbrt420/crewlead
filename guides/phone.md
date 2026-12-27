# The agent phone

An Android phone (1080 x 2400) runs on the host for this run. It is shared
with other runs, one at a time: you have it for this step, and it starts
clean, with no app and no data from anyone before you. The phone has no
internet: the app reaches your backend and nothing else. You drive it
through the device bridge with curl. Every call needs the token:

```sh
B="$AGENT_BRIDGE_URL"; H="authorization: Bearer $AGENT_BRIDGE_TOKEN"
```

1. Start the backend first (step 1 above), commit your work, then build the
   branch's app: `curl -s -m 1500 -XPOST -H "$H" $B/app/build`. It builds the
   last commit of your branch in a locked down build container (not in your
   sandbox, not on the host), installs the app fresh and opens it, pointed at
   your backend. The first build of an issue downloads every package and can
   take 10 to 15 minutes. Later ones take 2 to 5. Wait for the answer, do not
   call it twice at once.
   - Only committed files are built. The branch may change build files
     (`pubspec.yaml`, Gradle files, `android/`) like any other file. Git LFS
     files and submodules are not part of the build.
   - Each build is a fresh install: the app's data is gone, so sign in again.
   - `ok:false` tells you what to do through `error`:
     - `build_failed`: the build ran and broke, or left no valid APK. The
       message is the end of the build output. Your own change is the first
       suspect: fix it, commit and build again. If it still fails, that is a
       failed check, with the error as evidence.
     - `build_timeout`: the build hit its time limit. Build once more (the
       packages are cached now). If it happens again, mark the app steps
       `human` with that reason.
     - `phone_busy`: another run had the phone for the whole time this
       run could wait in line. Do not try again: mark the app steps `human`
       with that reason.
     - `build_unavailable`: the PC's build setup is missing or broken (the
       message says what). You can not fix it: mark the app steps `human`
       with the message.
     - `build_stopped`: the run is ending. Stop.
2. Start recording before you walk: `curl -s -XPOST -H "$H" $B/record/start`.
   Stop it when the app steps are done: `curl -s -XPOST -H "$H" $B/record/stop`.
3. Narrate for the owner, who watches the video later with your voice over:
   `curl -s -XPOST -H "$H" -H 'content-type: application/json' $B/narrate -d '{"text":"..."}'`
   One short, plain English sentence each time something worth seeing
   happens: what you are about to do, or what the screen now shows. Say it
   right before or after the action. No jargon, no ids, no dashes. About one
   line every 10 to 20 seconds of walking.
4. See the screen: `curl -s -H "$H" $B/ui` lists every label with its center
   `x,y` (use these to tap). `curl -s -H "$H" $B/screen -o /tmp/s.png` gives
   a screenshot you can look at with your Read tool when the labels are not
   enough.
5. Act:
   - tap: `-XPOST $B/tap -d '{"x":540,"y":1200}'`
   - swipe (scroll): `-XPOST $B/swipe -d '{"x1":540,"y1":1800,"x2":540,"y2":600,"ms":300}'`
   - type into the focused field: `-XPOST $B/text -d '{"text":"owner@walk.test"}'`
     (letters, digits and `@ . - + : , /` and spaces only, not starting
     with a dash). Coordinates are JSON numbers, not text.
   - keys: `-XPOST $B/key -d '{"key":"back"}'` (back, home, enter, tab, delete, escape)
   - restart the app: `-XPOST $B/app/restart`
   Send JSON with `-H 'content-type: application/json'`. After an action,
   wait a second and look again before the next one.
6. Screenshots for the report: `-XPOST $B/shot -d '{"name":"issue-notes-after"}'`
   saves `shot-issue-notes-after.png` into the report folder. Take one for
   each acceptance check you verify on screen, named after what it proves.
7. Sign in with an account you made through the API (step 2 above). Use
   email and password; login codes come from the dev echo endpoint if needed.

An app check passes only when you saw it on screen. Put what you saw in the
evidence, and the screenshot name.
