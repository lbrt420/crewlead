# The agent phone

An Android phone (1080 x 2400) runs on the host for this run. You drive it
through the device bridge with curl. Every call needs the token:

```sh
B="$AGENT_BRIDGE_URL"; H="authorization: Bearer $AGENT_BRIDGE_TOKEN"
```

1. Start the backend first (step 1 above), then build the branch's app:
   `curl -s -XPOST -H "$H" $B/app/build` (takes 2 to 5 minutes). It builds
   HEAD of your branch, installs it and opens it, pointed at your backend.
   `ok:false` with `build_files_changed` or `phone_busy`: mark the app steps
   `human` with that reason. `build_failed`: that is a failed check, with the
   error as evidence.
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
     (letters, digits and `@ . - + : , /` and spaces only)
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
