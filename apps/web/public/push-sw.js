// Push-only service worker. It has no fetch handler and no caches, so it never serves app code.
const DEFAULT_TITLE = "T3 Code";
const ICON_URL = "/icon-192x192.png";
const OPEN_PATH_MESSAGE = "t3code:open-path";
const PUSH_ALERT_MESSAGE = "t3code:push-alert";
// Thread alerts the page can show itself; it has none for the settings test.
const PAGE_ALERT_OUTCOMES = new Set(["completed", "failed", "approval", "input"]);
const THREAD_PATH = /^\/[^/?#]+\/[^/?#]+$/;

// WebKit revokes the subscription after a few pushes that show nothing, so it always shows one.
// Chromium waives that rule while a tab of this origin is visible and desktop Firefox while one is
// open; Firefox on Android and unknown engines get no waiver. userAgentData is Chromium-only.
const MAY_SKIP_WHEN_FOCUSED = (() => {
  const { userAgent, userAgentData } = self.navigator ?? {};
  const ua = typeof userAgent === "string" ? userAgent : "";
  // Every iOS browser pushes through WebKit.
  if (/\b(?:iPhone|iPad|iPod)\b/.test(ua)) return false;
  const chromium = userAgentData != null && /\b(?:Chrome|Chromium)\//.test(ua);
  const desktopFirefox =
    /\bGecko\/\d/.test(ua) && /\bFirefox\//.test(ua) && !/\b(?:Android|Mobile)\b/.test(ua);
  return chromium || desktopFirefox;
})();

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
  const t3 = readObject(payload.t3);
  const title =
    typeof notification.title === "string" && notification.title.trim() !== ""
      ? notification.title
      : DEFAULT_TITLE;
  const options = {
    icon: ICON_URL,
    badge: ICON_URL,
    data: { path: safePath(t3.path) },
  };
  if (typeof notification.body === "string") options.body = notification.body;
  if (typeof notification.tag === "string" && notification.tag !== "") {
    options.tag = notification.tag;
    // Chrome otherwise replaces an earlier alert for the same thread without alerting again.
    options.renotify = true;
  }
  const pageAlert =
    PAGE_ALERT_OUTCOMES.has(t3.outcome) && THREAD_PATH.test(options.data.path)
      ? {
          type: PUSH_ALERT_MESSAGE,
          outcome: t3.outcome,
          path: options.data.path,
          body: options.body,
        }
      : null;
  event.waitUntil(notify(title, options, pageAlert));
});

// A focused app window alerts in the page, as it does without push, so a system alert would repeat
// it. The page applies its rules now, not when it saw the change: it may have been in the background
// then and left the alert to this push, which can come seconds later.
async function notify(title, options, pageAlert) {
  if (pageAlert !== null && MAY_SKIP_WHEN_FOCUSED) {
    const client = await focusedAppWindow();
    if (client !== null && post(client, pageAlert)) {
      // An older alert for the thread, such as an approval since given, would otherwise stay up.
      if (options.tag !== undefined) await closeNotifications(options.tag);
      return;
    }
  }
  try {
    await self.registration.showNotification(title, options);
  } catch {
    await self.registration.showNotification(DEFAULT_TITLE, { icon: ICON_URL });
  }
}

async function focusedAppWindow() {
  try {
    const windows = await appWindows();
    return (
      windows.find((client) => client.focused === true && client.visibilityState === "visible") ??
      null
    );
  } catch {
    return null;
  }
}

function post(client, message) {
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage takes a transfer list, not a target origin
    client.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

async function closeNotifications(tag) {
  try {
    const shown = await self.registration.getNotifications({ tag });
    for (const notification of shown) notification.close();
  } catch {
    // The page has the alert; an older one left up must not fail the push.
  }
}

// A same-origin frame inside another page (a document preview, say) neither routes the app nor
// counts as an open tab of this origin for the browser.
async function appWindows() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.filter((client) => {
    if (client.frameType === "nested") return false;
    try {
      return new URL(client.url).origin === self.location.origin;
    } catch {
      return false;
    }
  });
}

async function openPath(path) {
  const sameOrigin = await appWindows();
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
  post(client, { type: OPEN_PATH_MESSAGE, path });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = readObject(event.notification.data);
  event.waitUntil(openPath(safePath(data.path)));
});
