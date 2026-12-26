# The browser

A real Chrome (1280 x 800) runs on the host for this run. It reaches your
sandbox as `http://localhost:3000` (the site) and `http://localhost:4000`
(the backend), and nothing else: other sites are blocked. Drive it with curl
through the bridge, with the same token:

```sh
B="$AGENT_BRIDGE_URL"; H="authorization: Bearer $AGENT_BRIDGE_TOKEN"; J='content-type: application/json'
```

1. Start the backend first (step 1 above), then the site, in the background,
   and wait until it answers (the first page compile takes a minute or two):
   use the site start command given above,
   then `curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/` until
   it says 200. It must listen on 0.0.0.0, or the browser cannot reach it.
   If it does not start, read `/tmp/web.log` and report a failed check.
2. Start recording before you walk: `curl -s -XPOST -H "$H" $B/web/record/start`.
   Stop it when the web steps are done: `curl -s -XPOST -H "$H" $B/web/record/stop`.
3. Narrate as for the phone: `curl -s -XPOST -H "$H" -H "$J" $B/narrate -d '{"text":"...","device":"web"}'`.
   One short plain sentence when something worth seeing happens. Do not
   narrate the waiting.
4. Open a page: `curl -s -XPOST -H "$H" -H "$J" $B/web/open -d '{"path":"/login"}'`.
5. See it:
   - `curl -s -H "$H" $B/web/ui` lists the url, headings and every visible
     control with a `ref` number, its name and value. Refs change after each
     action: read the list again before you act.
   - `curl -s -H "$H" $B/web/text` gives the page's text.
   - `curl -s -H "$H" $B/web/screen -o /tmp/w.png` gives a screenshot; look at
     it with your Read tool to judge layout.
   - `curl -s -H "$H" $B/web/problems` lists console errors, page errors and
     5xx answers since you last asked. Check it after each page.
6. Act (all POST with `-H "$J"`):
   - click: `$B/web/click -d '{"ref":12}'` (or `{"x":640,"y":400}`)
   - type into a field (replaces its text): `$B/web/type -d '{"ref":7,"text":"owner@walk.test"}'`
   - pick in a select: `$B/web/select -d '{"ref":9,"value":"es"}'`
   - key: `$B/web/key -d '{"key":"Enter"}'` (Enter, Tab, Escape, Backspace, arrows, PageUp/PageDown, Home, End, Space)
   - scroll: `$B/web/scroll -d '{"dy":600}'`
7. Screenshots for the report: `$B/web/shot -d '{"name":"clients-table"}'`
   saves `shot-web-clients-table.png`. One for each web check you verify,
   named after what it proves.
8. Sign in through the site's own login page with an account you made
   through the API.

A web check passes only when you saw it in the browser. Put what you saw in
the evidence, and the screenshot name.
