// @effect-diagnostics nodeBuiltinImport:off - evaluates the plain service worker script in node.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import { parseOpenPathMessage } from "./webPush.logic";

const ORIGIN = "https://box.tail.ts.net";
const THREAD_PATH = "/env-1/thread-1";
const ICON = "/icon-192x192.png";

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
  options: { readonly focused?: boolean; readonly frameType?: string } = {},
) {
  return {
    url,
    focused: options.focused ?? false,
    frameType: options.frameType ?? "top-level",
    focus: vi.fn(async () => undefined),
    postMessage: vi.fn(),
  };
}

type WindowClient = ReturnType<typeof windowClient>;

function loadServiceWorker(
  options: {
    readonly windows?: ReadonlyArray<WindowClient>;
    readonly rejectFirstNotification?: boolean;
  } = {},
) {
  const listeners = new Map<string, (event: object) => void>();
  let rejectNext = options.rejectFirstNotification ?? false;
  const showNotification = vi.fn(async (_title: string, _options?: object) => {
    if (!rejectNext) return;
    rejectNext = false;
    throw new TypeError("Invalid notification options.");
  });
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: object) => void) => {
      listeners.set(type, listener);
    },
    skipWaiting: vi.fn(async () => undefined),
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async (_options: object) => options.windows ?? []),
      openWindow: vi.fn(async (_url: string) => null),
    },
    registration: { showNotification },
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

  return { self, listeners, showNotification, dispatch, push, click };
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
