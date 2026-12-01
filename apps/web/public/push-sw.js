// Push-only service worker. It has no fetch handler and no caches, so it never serves app code.
const DEFAULT_TITLE = "T3 Code";
const ICON_URL = "/icon-192x192.png";
const OPEN_PATH_MESSAGE = "t3code:open-path";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Same-origin paths only: URL parsing drops tabs and newlines and reads `\` as `/`, and removing
// dot segments can leave `//host`, which opens another site, so the result is checked too.
function safePath(value) {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  try {
    const url = new URL(value, self.location.origin);
    const path = url.pathname + url.search + url.hash;
    return url.origin === self.location.origin && !path.startsWith("//") ? path : "/";
  } catch {
    return "/";
  }
}

function readObject(value) {
  return typeof value === "object" && value !== null ? value : {};
}

function readPayload(event) {
  try {
    return readObject(event.data ? event.data.json() : null);
  } catch {
    return {};
  }
}

self.addEventListener("push", (event) => {
  const payload = readPayload(event);
  const notification = readObject(payload.notification);
  const title =
    typeof notification.title === "string" && notification.title.trim() !== ""
      ? notification.title
      : DEFAULT_TITLE;
  const options = {
    icon: ICON_URL,
    badge: ICON_URL,
    data: { path: safePath(readObject(payload.t3).path) },
  };
  if (typeof notification.body === "string") options.body = notification.body;
  if (typeof notification.tag === "string" && notification.tag !== "") {
    options.tag = notification.tag;
    // Chrome otherwise replaces an earlier alert for the same thread without alerting again.
    options.renotify = true;
  }
  // WebKit revokes the subscription after a few pushes that show nothing, so always show one.
  event.waitUntil(
    self.registration
      .showNotification(title, options)
      .catch(() => self.registration.showNotification(DEFAULT_TITLE, { icon: ICON_URL })),
  );
});

async function openPath(path) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // A same-origin frame inside a page (a document preview, say) does not route the app.
  const sameOrigin = windows.filter((client) => {
    if (client.frameType === "nested") return false;
    try {
      return new URL(client.url).origin === self.location.origin;
    } catch {
      return false;
    }
  });
  const client = sameOrigin.find((candidate) => candidate.focused) ?? sameOrigin[0];
  if (!client) {
    await self.clients.openWindow(path);
    return;
  }
  try {
    await client.focus();
  } catch {
    // Focus can be refused; the open window still navigates.
  }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage takes a transfer list, not a target origin
  client.postMessage({ type: OPEN_PATH_MESSAGE, path });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = readObject(event.notification.data);
  event.waitUntil(openPath(safePath(data.path)));
});
