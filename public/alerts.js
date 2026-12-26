// Alerts card on the Settings page: phone notifications when a run finishes.
// iPhone only allows them for the dashboard added to the home screen.

const TIMEOUT_MS = 10_000;

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function keyBytes(b64url) {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.message || (res.status === 403 ? "This login may not change alerts." : "The server said no. Try again."));
  return json;
}

// Alerts from before this device turned alerts on are history, not news: the
// worker shares this cache and skips them.
async function markExistingShown() {
  try {
    const res = await fetch("/api/push/latest", { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const alerts = res.ok ? await res.json() : [];
    const cache = await caches.open("alerts-shown");
    for (const a of Array.isArray(alerts) ? alerts : []) {
      if (typeof a?.id === "string") await cache.put(`/shown/${a.id}`, new Response("1"));
    }
  } catch {
    // Worst case the first alert brings a few old ones along.
  }
}

export function setupAlerts({ announce }) {
  const $ = (id) => document.getElementById(id);
  const dom = {
    status: $("alerts-status"),
    statusText: $("alerts-status-text"),
    hint: $("alerts-hint"),
    actions: $("alerts-actions"),
    on: $("alerts-on"),
    test: $("alerts-test"),
    off: $("alerts-off"),
    error: $("alerts-error"),
  };
  let canEdit = false;
  let busy = null; // "on" | "test" | "off"
  let subscription = null;
  let note = "";
  // The server forgets a device when the push service says it is gone, or
  // when its file is reset. Telling it again on each load keeps "On" true.
  let synced = false;
  async function resync() {
    if (synced || !canEdit || !subscription) return;
    synced = true;
    try {
      await postJson("/api/push/subscribe", { endpoint: subscription.endpoint });
    } catch {
      synced = false;
    }
  }

  // Registered at load so a push that arrives later always has a worker.
  const ready = supported()
    ? navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)
    : Promise.resolve(null);
  ready
    .then((reg) => reg?.pushManager.getSubscription())
    .then((sub) => {
      subscription = sub ?? null;
      paint();
      resync();
    })
    .catch(() => paint());

  function mode() {
    if (isIos() && !isStandalone()) return "install";
    if (!supported()) return "unsupported";
    if (Notification.permission === "denied") return "denied";
    return subscription ? "on" : "off";
  }

  const COPY = {
    install: ["Add to Home Screen first", "On iPhone, alerts only work in the dashboard opened from your home screen. In Safari tap Share, then Add to Home Screen, and open it from there."],
    unsupported: ["Not available here", "This browser cannot show alerts. Use the home screen app on your iPhone."],
    denied: ["Blocked", "Alerts are blocked for this app. Allow them in the phone's Settings, Notifications, Agents."],
    off: ["Off", "Get a notification when a run is ready for PR, needs a human, fails or is blocked. Tap it to open the run."],
    on: ["On for this device", "You get a notification when a run is ready for PR, needs a human, fails or is blocked."],
  };

  function setButton(btn, { hidden, label, busyLabel, isBusy }) {
    btn.hidden = hidden;
    btn.setAttribute("aria-disabled", String(!canEdit || Boolean(busy)));
    const text = isBusy ? busyLabel : label;
    if (btn.textContent !== text) btn.textContent = text;
  }

  function paint() {
    const m = mode();
    const [label, hint] = COPY[m];
    dom.status.dataset.state = m;
    if (dom.statusText.textContent !== label) dom.statusText.textContent = label;
    const shownHint = note || hint;
    if (dom.hint.textContent !== shownHint) dom.hint.textContent = shownHint;
    dom.actions.hidden = !(m === "on" || m === "off");
    setButton(dom.on, { hidden: m !== "off", label: "Turn on alerts", busyLabel: "Asking", isBusy: busy === "on" });
    setButton(dom.test, { hidden: m !== "on", label: "Send a test", busyLabel: "Sending", isBusy: busy === "test" });
    setButton(dom.off, { hidden: m !== "on", label: "Turn off", busyLabel: "Turning off", isBusy: busy === "off" });
  }

  function fail(err) {
    dom.error.textContent = err instanceof Error && err.message ? err.message : "Something went wrong. Try again.";
  }

  async function run(kind, fn) {
    if (!canEdit || busy) return;
    busy = kind;
    note = "";
    dom.error.textContent = "";
    paint();
    try {
      await fn();
    } catch (err) {
      fail(err);
    } finally {
      busy = null;
      paint();
    }
  }

  // Must run straight from the tap: iPhone only asks for permission then.
  dom.on.addEventListener("click", () =>
    run("on", async () => {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        if (permission === "denied") return;
        throw new Error("Alerts were not allowed. Tap Turn on alerts and choose Allow.");
      }
      const reg = await ready;
      const keyRes = await fetch("/api/push/key", { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const { publicKey, message } = (await keyRes.json().catch(() => null)) ?? {};
      if (!keyRes.ok || !publicKey) throw new Error(message || "The server has no alert key yet. Restart it and try again.");
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
      await postJson("/api/push/subscribe", { endpoint: sub.endpoint });
      subscription = sub;
      synced = true;
      await markExistingShown();
      announce?.("Alerts on");
    }),
  );

  dom.test.addEventListener("click", () =>
    run("test", async () => {
      await postJson("/api/push/test", { endpoint: subscription?.endpoint });
      note = "Test sent. It should arrive in a few seconds.";
      announce?.("Test alert sent");
    }),
  );

  dom.off.addEventListener("click", () =>
    run("off", async () => {
      const endpoint = subscription?.endpoint;
      await subscription?.unsubscribe();
      subscription = null;
      synced = false;
      // The device is off either way; the server forgets it when it can.
      if (endpoint) await postJson("/api/push/unsubscribe", { endpoint }).catch(() => {});
      announce?.("Alerts off");
    }),
  );

  // A notification tapped while the app is open.
  navigator.serviceWorker?.addEventListener("message", (event) => {
    if (event.data?.type === "open-run" && typeof event.data.runId === "string") onOpenRun?.(event.data.runId, typeof event.data.tab === "string" ? event.data.tab : null);
  });
  let onOpenRun = null;

  paint();
  return {
    setCapabilities(caps) {
      canEdit = caps.canStartRuns === true;
      paint();
      resync();
    },
    onOpenRun(fn) {
      onOpenRun = fn;
    },
  };
}
