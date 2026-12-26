// Service worker for run alerts. Pushes arrive empty (no text passes through
// Apple or Google); the alert itself is fetched from this dashboard.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const SHOWN_CACHE = "alerts-shown";

async function wasShown(id) {
  const cache = await caches.open(SHOWN_CACHE);
  return Boolean(await cache.match(`/shown/${id}`));
}

async function markShown(id) {
  const cache = await caches.open(SHOWN_CACHE);
  await cache.put(`/shown/${id}`, new Response("1"));
}

async function showLatest() {
  let alerts = [];
  try {
    // A stalled request must not keep the notification from showing: iOS
    // revokes push for apps that receive pushes without showing one.
    const res = await fetch("/api/push/latest", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (res.ok) alerts = await res.json();
  } catch {
    // Off the tailnet: still show something, iOS revokes push otherwise.
  }
  const fresh = [];
  for (const a of Array.isArray(alerts) ? alerts : []) {
    if (a && typeof a.id === "string" && !(await wasShown(a.id))) fresh.push(a);
  }
  if (!fresh.length) {
    return self.registration.showNotification("Agent department", {
      body: "A run changed. Open the dashboard to see it.",
      icon: "/icons/icon-192.png",
      tag: "agents-fallback",
      data: { url: "/" },
    });
  }
  // Oldest first, so the newest ends up on top.
  for (const a of fresh.reverse()) {
    await markShown(a.id);
    await self.registration.showNotification(String(a.title ?? "Agent department"), {
      body: String(a.body ?? ""),
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: a.runId ? `run-${a.runId}` : a.id,
      data: { url: typeof a.url === "string" && a.url.startsWith("/") ? a.url : "/", runId: a.runId ?? null },
    });
  }
}

self.addEventListener("push", (event) => event.waitUntil(showLatest()));

// The browser may replace an expired subscription; tell the dashboard the new
// address or alerts would stop without anyone noticing.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const { publicKey } = await (await fetch("/api/push/key")).json();
      const raw = atob(publicKey.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(publicKey.length / 4) * 4, "="));
      const sub =
        event.newSubscription ??
        (await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)),
        }));
      await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
    })().catch(() => {}),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url = "/", runId = null } = event.notification.data ?? {};
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = open.find((c) => new URL(c.url).origin === self.location.origin);
      if (client) {
        await client.focus();
        // An alert may name a tab to open, the Live tab when the phone starts.
        const tab = new URL(url, self.location.origin).searchParams.get("tab");
        if (runId) client.postMessage({ type: "open-run", runId, tab });
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
