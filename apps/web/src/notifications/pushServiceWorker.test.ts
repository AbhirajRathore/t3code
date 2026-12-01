// @effect-diagnostics nodeBuiltinImport:off - evaluates the plain service worker script in node.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { WebPushOutcome } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { parseOpenPathMessage, parsePushAlertMessage } from "./webPush.logic";

const ORIGIN = "https://box.tail.ts.net";
const THREAD_PATH = "/env-1/thread-1";
const ICON = "/icon-192x192.png";

const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const EDGE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const CHROME_ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const FIREFOX_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
const IPHONE_APP_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const UA_DATA = { brands: [{ brand: "Chromium", version: "131" }], mobile: false };
const chromium = (userAgent: string) => ({ userAgent, userAgentData: UA_DATA });

const source = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../public/push-sw.js"),
  "utf8",
);
// Same realm as the test, with `self` bound to the fake service worker global.
const runServiceWorker = NodeVM.runInThisContext(`(function (self) {\n${source}\n})`) as (
  self: unknown,
) => void;

function windowClient(
  url: string,
  options: {
    readonly focused?: boolean;
    readonly frameType?: string;
    readonly visibilityState?: "visible" | "hidden";
  } = {},
) {
  return {
    url,
    focused: options.focused ?? false,
    frameType: options.frameType ?? "top-level",
    visibilityState: options.visibilityState ?? "visible",
    focus: vi.fn(async () => undefined),
    postMessage: vi.fn(),
  };
}

type WindowClient = ReturnType<typeof windowClient>;

function loadServiceWorker(
  options: {
    readonly windows?: ReadonlyArray<WindowClient>;
    readonly matchAll?: () => Promise<ReadonlyArray<WindowClient>>;
    readonly rejectFirstNotification?: boolean;
    readonly shown?: ReadonlyArray<{ readonly tag: string }>;
    readonly getNotifications?: () => Promise<never>;
    readonly navigator?:
      | { readonly userAgent: string; readonly userAgentData?: object }
      | undefined;
  } = {},
) {
  const listeners = new Map<string, (event: object) => void>();
  let rejectNext = options.rejectFirstNotification ?? false;
  const showNotification = vi.fn(async (_title: string, _options?: object) => {
    if (!rejectNext) return;
    rejectNext = false;
    throw new TypeError("Invalid notification options.");
  });
  const shown = (options.shown ?? []).map(({ tag }) => ({ tag, close: vi.fn() }));
  const getNotifications = vi.fn(async (filter: { readonly tag: string }) =>
    options.getNotifications
      ? options.getNotifications()
      : shown.filter((notification) => notification.tag === filter.tag),
  );
  const self = {
    location: { origin: ORIGIN },
    navigator: options.navigator,
    addEventListener: (type: string, listener: (event: object) => void) => {
      listeners.set(type, listener);
    },
    skipWaiting: vi.fn(async () => undefined),
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async (_options: object) =>
        options.matchAll ? options.matchAll() : (options.windows ?? []),
      ),
      openWindow: vi.fn(async (_url: string) => null),
    },
    registration: { showNotification, getNotifications },
  };
  runServiceWorker(self);

  /** Returns what the handler passed to `waitUntil`, which it must call before returning. */
  function dispatch(type: string, event: object = {}): Promise<unknown> {
    const waited: Array<Promise<unknown>> = [];
    const listener = listeners.get(type);
    if (!listener) throw new Error(`No ${type} listener.`);
    listener({ ...event, waitUntil: (promise: Promise<unknown>) => waited.push(promise) });
    expect(waited).toHaveLength(1);
    return Promise.all(waited);
  }

  function push(data: { json(): unknown } | null) {
    return dispatch("push", { data });
  }

  function click(data: unknown) {
    const notification = { data, close: vi.fn() };
    return { notification, done: dispatch("notificationclick", { notification }) };
  }

  return { self, listeners, showNotification, getNotifications, shown, dispatch, push, click };
}

function jsonData(payload: unknown) {
  return { json: () => payload };
}

describe("push-sw.js", () => {
  it("activates at once and only handles push events", async () => {
    const worker = loadServiceWorker();
    expect([...worker.listeners.keys()]).toEqual([
      "install",
      "activate",
      "push",
      "notificationclick",
    ]);
    worker.listeners.get("install")?.({});
    expect(worker.self.skipWaiting).toHaveBeenCalledOnce();
    await worker.dispatch("activate");
    expect(worker.self.clients.claim).toHaveBeenCalledOnce();
  });

  it("shows the thread notification with only the path as data", async () => {
    const worker = loadServiceWorker();
    await worker.push(
      jsonData({
        web_push: 8030,
        notification: {
          title: "Thread completed",
          body: "Fix the login flow",
          tag: "t3-thread-tag",
          silent: false,
          navigate: `${ORIGIN}${THREAD_PATH}`,
        },
        t3: { outcome: "completed", path: THREAD_PATH },
      }),
    );
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Thread completed", {
      body: "Fix the login flow",
      tag: "t3-thread-tag",
      renotify: true,
      icon: ICON,
      badge: ICON,
      data: { path: THREAD_PATH },
    });
  });

  // WebKit revokes the subscription after a few pushes that show nothing.
  it.each([
    [
      "a payload that is not JSON",
      {
        json: () => {
          throw new SyntaxError("Unexpected token");
        },
      },
    ],
    ["an empty push", null],
    ["a JSON payload that is not an object", jsonData("hello")],
    ["a payload with a blank title", jsonData({ notification: { title: "  " } })],
  ])("still shows a notification for %s", async (_name, data) => {
    const worker = loadServiceWorker();
    await worker.push(data);
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("T3 Code", {
      icon: ICON,
      badge: ICON,
      data: { path: "/" },
    });
  });

  it("falls back to a plain notification when the browser rejects the options", async () => {
    const worker = loadServiceWorker({ rejectFirstNotification: true });
    await worker.push(jsonData({ notification: { title: "Approval needed", tag: "t" } }));
    expect(worker.showNotification).toHaveBeenCalledTimes(2);
    expect(worker.showNotification).toHaveBeenLastCalledWith("T3 Code", { icon: ICON });
  });

  describe("with the app window in front", () => {
    const TAG = "t3-thread-tag";
    const alertPayload = (t3: object = { outcome: "completed", path: THREAD_PATH }) => ({
      notification: { title: "Thread completed", body: "Fix the login flow", tag: TAG },
      t3,
    });
    const pushAlert = (worker: ReturnType<typeof loadServiceWorker>, t3?: object) =>
      worker.push(jsonData(alertPayload(t3)));
    const focusedApp = () => windowClient(`${ORIGIN}${THREAD_PATH}`, { focused: true });

    // These engines waive the always-show rule while the page is open. The page may have left the
    // alert to push while it was in the background, so it decides now by its own rules.
    it.each([
      ["Chrome", chromium(CHROME_UA)],
      ["Edge", chromium(EDGE_UA)],
      ["Chrome on Android", chromium(CHROME_ANDROID_UA)],
      ["Firefox on a computer", { userAgent: FIREFOX_UA }],
    ])("hands the alert to the focused window on %s", async (_name, navigator) => {
      const background = windowClient(`${ORIGIN}/settings`);
      const focused = focusedApp();
      const worker = loadServiceWorker({ navigator, windows: [background, focused] });
      await pushAlert(worker);
      expect(worker.self.clients.matchAll).toHaveBeenCalledExactlyOnceWith({
        type: "window",
        includeUncontrolled: true,
      });
      expect(worker.showNotification).not.toHaveBeenCalled();
      expect(focused.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: "t3code:push-alert",
        outcome: "completed",
        path: THREAD_PATH,
        body: "Fix the login flow",
      });
      expect(parsePushAlertMessage(focused.postMessage.mock.calls[0]?.[0])).toEqual({
        outcome: "completed",
        environmentId: "env-1",
        threadId: "thread-1",
        body: "Fix the login flow",
      });
      expect(background.postMessage).not.toHaveBeenCalled();
    });

    it.each(WebPushOutcome.literals)("hands over a %s alert", async (outcome) => {
      const focused = focusedApp();
      const worker = loadServiceWorker({ navigator: chromium(CHROME_UA), windows: [focused] });
      await pushAlert(worker, { outcome, path: THREAD_PATH });
      expect(worker.showNotification).not.toHaveBeenCalled();
      expect(parsePushAlertMessage(focused.postMessage.mock.calls[0]?.[0])?.outcome).toBe(outcome);
    });

    // An older alert for the thread, such as an approval since given, must not outlive this one.
    it("closes the thread's earlier notifications when it hands an alert over", async () => {
      const worker = loadServiceWorker({
        navigator: chromium(CHROME_UA),
        windows: [focusedApp()],
        shown: [{ tag: TAG }, { tag: "another-thread" }, { tag: TAG }],
      });
      await pushAlert(worker);
      expect(worker.getNotifications).toHaveBeenCalledExactlyOnceWith({ tag: TAG });
      expect(worker.shown.map(({ close }) => close.mock.calls.length)).toEqual([1, 0, 1]);
      expect(worker.showNotification).not.toHaveBeenCalled();
    });

    it("still hands the alert over when the earlier notifications cannot be read", async () => {
      const focused = focusedApp();
      const worker = loadServiceWorker({
        navigator: chromium(CHROME_UA),
        windows: [focused],
        getNotifications: async () => {
          throw new Error("Notifications unavailable.");
        },
      });
      await pushAlert(worker);
      expect(worker.getNotifications).toHaveBeenCalledOnce();
      expect(focused.postMessage).toHaveBeenCalledOnce();
      expect(worker.showNotification).not.toHaveBeenCalled();
    });

    it("shows the alert when the focused window cannot take it", async () => {
      const focused = focusedApp();
      focused.postMessage.mockImplementation(() => {
        throw new DOMException("The window is gone.", "InvalidStateError");
      });
      const worker = loadServiceWorker({ navigator: chromium(CHROME_UA), windows: [focused] });
      await pushAlert(worker);
      expect(worker.showNotification).toHaveBeenCalledOnce();
      expect(worker.getNotifications).not.toHaveBeenCalled();
    });

    // A push the page could not show must not vanish.
    it.each([
      ["no outcome", { path: THREAD_PATH }],
      ["an unknown outcome", { outcome: "archived", path: THREAD_PATH }],
      ["a path that names no thread", { outcome: "completed", path: "/settings" }],
      ["a path the worker refuses", { outcome: "completed", path: "//evil.example/x" }],
    ])("shows an alert with %s on Chrome", async (_name, t3) => {
      const focused = focusedApp();
      const worker = loadServiceWorker({ navigator: chromium(CHROME_UA), windows: [focused] });
      await pushAlert(worker, t3);
      expect(worker.showNotification).toHaveBeenCalledOnce();
      expect(focused.postMessage).not.toHaveBeenCalled();
    });

    // Settings sends its test from a focused window, and nothing in the page shows it.
    it("still shows the settings test notification on Chrome", async () => {
      const worker = loadServiceWorker({ navigator: chromium(CHROME_UA), windows: [focusedApp()] });
      await worker.push(
        jsonData({
          notification: { title: "Test notification", body: "It works" },
          t3: { outcome: "test", path: "/" },
        }),
      );
      expect(worker.showNotification).toHaveBeenCalledOnce();
      expect(worker.showNotification.mock.calls[0]?.[0]).toBe("Test notification");
    });

    // WebKit revokes the subscription after pushes that show nothing; others get no waiver.
    it.each([
      [
        "Safari on a Mac",
        {
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
        },
      ],
      ["an iPhone Home Screen app", { userAgent: IPHONE_APP_UA }],
      [
        "Chrome on iPhone",
        {
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
        },
      ],
      ["an iOS browser that reports Chromium", chromium(`${IPHONE_APP_UA} Chrome/131.0.0.0`)],
      ["a browser that only claims to be Chrome", { userAgent: CHROME_UA }],
      [
        "Firefox on Android",
        { userAgent: "Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0" },
      ],
      ["an unknown browser", undefined],
    ])("still shows the alert on %s", async (_name, navigator) => {
      const focused = focusedApp();
      const worker = loadServiceWorker({ navigator, windows: [focused], shown: [{ tag: TAG }] });
      await pushAlert(worker);
      expect(worker.showNotification).toHaveBeenCalledOnce();
      expect(worker.showNotification.mock.calls[0]?.[0]).toBe("Thread completed");
      expect(focused.postMessage).not.toHaveBeenCalled();
      expect(worker.shown[0]?.close).not.toHaveBeenCalled();
    });

    it.each([
      ["no window is focused", [windowClient(`${ORIGIN}${THREAD_PATH}`)]],
      [
        "the focused window is hidden",
        [windowClient(`${ORIGIN}/`, { focused: true, visibilityState: "hidden" })],
      ],
      [
        "only a frame inside another page is focused",
        [windowClient(`${ORIGIN}/preview`, { focused: true, frameType: "nested" })],
      ],
      ["only another site is focused", [windowClient("https://other.example/", { focused: true })]],
    ])("shows the alert in Chrome when %s", async (_name, windows) => {
      const worker = loadServiceWorker({ navigator: chromium(CHROME_UA), windows });
      await pushAlert(worker);
      expect(worker.showNotification).toHaveBeenCalledOnce();
    });

    it("shows the alert when the window lookup fails", async () => {
      const worker = loadServiceWorker({
        navigator: chromium(CHROME_UA),
        matchAll: async () => {
          throw new Error("Clients unavailable.");
        },
      });
      await pushAlert(worker);
      expect(worker.showNotification).toHaveBeenCalledOnce();
    });

    it("keeps the push event open until the window lookup settles", async () => {
      let release = (_windows: ReadonlyArray<WindowClient>) => {};
      const worker = loadServiceWorker({
        navigator: chromium(CHROME_UA),
        matchAll: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      });
      let settled = false;
      const done = pushAlert(worker).then(() => {
        settled = true;
      });
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
      expect(worker.self.clients.matchAll).toHaveBeenCalledOnce();
      expect(settled).toBe(false);

      release([windowClient(`${ORIGIN}/`)]);
      await done;
      expect(worker.showNotification).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["a protocol-relative path", "//evil.example"],
    ["an absolute url", "https://evil.example/"],
    ["a backslash path", "/\\evil.example"],
    ["a path that parses to another host", "/\t/evil.example"],
    ["a dot segment before another host", "/.//evil.example"],
    ["an encoded dot segment before another host", "/%2e%2e//evil.example/x"],
    ["a parent segment before another host", "/a/..//evil.example"],
    ["a relative path", "thread-1"],
    ["a non-string path", 42],
  ])("opens the app root for %s", async (_name, path) => {
    const worker = loadServiceWorker();
    await worker.push(jsonData({ notification: { title: "Input needed" }, t3: { path } }));
    expect(worker.showNotification.mock.calls[0]?.[1]).toMatchObject({ data: { path: "/" } });

    const clicked = worker.click({ path });
    await clicked.done;
    expect(worker.self.clients.openWindow).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("focuses an open app window and tells it which thread to open", async () => {
    const otherSite = windowClient("https://other.example/", { focused: true });
    const background = windowClient(`${ORIGIN}/settings`);
    const focused = windowClient(`${ORIGIN}/env-1/thread-9`, { focused: true });
    const worker = loadServiceWorker({ windows: [otherSite, background, focused] });

    const clicked = worker.click({ path: THREAD_PATH });
    await clicked.done;

    expect(clicked.notification.close).toHaveBeenCalledOnce();
    expect(worker.self.clients.matchAll).toHaveBeenCalledWith({
      type: "window",
      includeUncontrolled: true,
    });
    expect(focused.focus).toHaveBeenCalledOnce();
    expect(focused.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "t3code:open-path",
      path: THREAD_PATH,
    });
    expect(parseOpenPathMessage(focused.postMessage.mock.calls[0]?.[0])).toBe(THREAD_PATH);
    expect(otherSite.postMessage).not.toHaveBeenCalled();
    expect(background.postMessage).not.toHaveBeenCalled();
    expect(worker.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it("skips a same-origin frame inside a page", async () => {
    const frame = windowClient(`${ORIGIN}/preview`, { focused: true, frameType: "nested" });
    const app = windowClient(`${ORIGIN}/settings`, { frameType: "auxiliary" });
    const worker = loadServiceWorker({ windows: [frame, app] });
    await worker.click({ path: THREAD_PATH }).done;
    expect(frame.focus).not.toHaveBeenCalled();
    expect(frame.postMessage).not.toHaveBeenCalled();
    expect(app.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "t3code:open-path",
      path: THREAD_PATH,
    });
  });

  it("still sends the path when the window refuses focus", async () => {
    const client = windowClient(`${ORIGIN}/`);
    client.focus.mockRejectedValueOnce(new Error("Not allowed to focus."));
    const worker = loadServiceWorker({ windows: [client] });
    await worker.click({ path: THREAD_PATH }).done;
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "t3code:open-path",
      path: THREAD_PATH,
    });
  });

  it("opens the thread in a new window when the app is not open", async () => {
    const worker = loadServiceWorker({ windows: [windowClient("https://other.example/")] });
    const clicked = worker.click({ path: THREAD_PATH });
    await clicked.done;
    expect(clicked.notification.close).toHaveBeenCalledOnce();
    expect(worker.self.clients.openWindow).toHaveBeenCalledExactlyOnceWith(THREAD_PATH);
  });
});
