import { describe, expect, it } from "vite-plus/test";

import {
  applicationServerKeyMatches,
  base64UrlToUint8Array,
  parseOpenPathMessage,
  parsePushAlertMessage,
  resolveWebPushSupport,
  subscriptionToRegisterInput,
  type WebPushEnvironment,
} from "./webPush.logic";

const desktopChrome: WebPushEnvironment = {
  isElectron: false,
  isHostedStaticApp: false,
  isSecureContext: true,
  hasServiceWorker: true,
  hasPushManager: true,
  hasNotification: true,
  isAppleMobile: false,
  isStandalone: false,
};

const iphoneSafariTab: WebPushEnvironment = {
  ...desktopChrome,
  hasPushManager: false,
  hasNotification: false,
  isAppleMobile: true,
};

const titles = {
  completed: "Fertig",
  failed: "Fehlgeschlagen",
  approval: "Freigabe nötig",
  input: "Eingabe nötig",
};

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function vapidKey(fill: number): Uint8Array<ArrayBuffer> {
  const key = new Uint8Array(65).fill(fill);
  key[0] = 0x04;
  return key;
}

describe("resolveWebPushSupport", () => {
  it.each([
    ["desktop Chrome over https", desktopChrome, "supported"],
    ["an iPhone Safari tab", iphoneSafariTab, "needs-home-screen"],
    [
      "an iPhone Home Screen app before iOS 16.4",
      { ...iphoneSafariTab, isStandalone: true },
      "ios-too-old",
    ],
    [
      "an iPhone Home Screen app on iOS 16.4+",
      { ...desktopChrome, isAppleMobile: true, isStandalone: true },
      "supported",
    ],
    [
      "plain http on a LAN address",
      { ...desktopChrome, isSecureContext: false, hasServiceWorker: false, hasPushManager: false },
      "needs-https",
    ],
    [
      "an iPhone tab over plain http",
      { ...iphoneSafariTab, isSecureContext: false },
      "needs-https",
    ],
    ["Electron", { ...desktopChrome, isElectron: true }, "unsupported"],
    ["the hosted static app", { ...desktopChrome, isHostedStaticApp: true }, "unsupported"],
    [
      "a desktop browser without PushManager",
      { ...desktopChrome, hasPushManager: false },
      "unsupported",
    ],
  ] as const)("resolves %s", (_name, environment, expected) => {
    expect(resolveWebPushSupport(environment)).toBe(expected);
  });
});

describe("base64UrlToUint8Array", () => {
  it("decodes the url-safe alphabet with or without padding", () => {
    expect(base64UrlToUint8Array("-_8")).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(base64UrlToUint8Array("AQ==")).toEqual(new Uint8Array([1]));
    expect(base64UrlToUint8Array(toBase64Url(vapidKey(7)))).toEqual(vapidKey(7));
  });

  it.each(["ab+c", "ab/c", "a b", "A"])("rejects %j", (value) => {
    expect(base64UrlToUint8Array(value)).toBeNull();
  });
});

describe("applicationServerKeyMatches", () => {
  it("matches only the same key bytes", () => {
    const serverKey = toBase64Url(vapidKey(1));
    expect(applicationServerKeyMatches(vapidKey(1).buffer, serverKey)).toBe(true);
    expect(applicationServerKeyMatches(vapidKey(2).buffer, serverKey)).toBe(false);
    expect(applicationServerKeyMatches(vapidKey(1).slice(0, 64).buffer, serverKey)).toBe(false);
    expect(applicationServerKeyMatches(null, serverKey)).toBe(false);
    expect(applicationServerKeyMatches(vapidKey(1).buffer, "not base64url!")).toBe(false);
  });
});

describe("subscriptionToRegisterInput", () => {
  const subscription = {
    endpoint: "https://web.push.apple.com/abc",
    expirationTime: null,
    keys: { p256dh: "p256dh-key", auth: "auth-secret" },
  };

  it("carries the origin and titles only when given", () => {
    expect(subscriptionToRegisterInput(subscription, "https://box.tail.ts.net", titles)).toEqual({
      endpoint: "https://web.push.apple.com/abc",
      keys: { p256dh: "p256dh-key", auth: "auth-secret" },
      appOrigin: "https://box.tail.ts.net",
      titles,
    });
    const bare = subscriptionToRegisterInput(subscription);
    expect(bare).not.toHaveProperty("appOrigin");
    expect(bare).not.toHaveProperty("titles");
  });

  it("rejects a subscription without an endpoint or keys", () => {
    expect(subscriptionToRegisterInput({ ...subscription, endpoint: "" })).toBeNull();
    expect(subscriptionToRegisterInput({ ...subscription, keys: { p256dh: "p" } })).toBeNull();
    expect(subscriptionToRegisterInput({ endpoint: subscription.endpoint })).toBeNull();
  });
});

describe("parseOpenPathMessage", () => {
  it("returns the thread path from the service worker message", () => {
    expect(parseOpenPathMessage({ type: "t3code:open-path", path: "/env%201/thread-1" })).toBe(
      "/env%201/thread-1",
    );
    expect(parseOpenPathMessage({ type: "t3code:open-path", path: "/a/b?x=1#y" })).toBe(
      "/a/b?x=1#y",
    );
  });

  it.each([
    ["a protocol-relative path", { type: "t3code:open-path", path: "//evil.com" }],
    ["a javascript: url", { type: "t3code:open-path", path: "javascript:alert(1)" }],
    ["an absolute url", { type: "t3code:open-path", path: "https://evil.com/" }],
    ["a backslash path", { type: "t3code:open-path", path: "/\\evil.com" }],
    ["a path that parses to another host", { type: "t3code:open-path", path: "/\t/evil.com" }],
    ["a dot segment before another host", { type: "t3code:open-path", path: "/.//evil.com" }],
    ["an encoded dot segment", { type: "t3code:open-path", path: "/%2e%2e//evil.com/x" }],
    ["a relative path", { type: "t3code:open-path", path: "thread" }],
    ["a non-string path", { type: "t3code:open-path", path: 42 }],
    ["another message type", { type: "other", path: "/thread" }],
    ["a message without a path", { type: "t3code:open-path" }],
    ["a string", "/thread"],
    ["null", null],
  ])("rejects %s", (_name, data) => {
    expect(parseOpenPathMessage(data)).toBeNull();
  });
});

describe("parsePushAlertMessage", () => {
  const message = (fields: object) => ({
    type: "t3code:push-alert",
    outcome: "approval",
    path: "/env%201/thread%2F1",
    body: "Fix the login flow",
    ...fields,
  });

  it("returns the thread and outcome of an alert the worker handed over", () => {
    expect(parsePushAlertMessage(message({}))).toEqual({
      outcome: "approval",
      environmentId: "env 1",
      threadId: "thread/1",
      body: "Fix the login flow",
    });
    expect(parsePushAlertMessage(message({ body: undefined }))?.body).toBeNull();
  });

  it.each([
    ["the settings test", message({ outcome: "test" })],
    ["a missing outcome", message({ outcome: undefined })],
    ["a path to another page", message({ path: "/settings" })],
    ["a longer path", message({ path: "/env/thread/extra" })],
    ["a path with a query", message({ path: "/env/thread?x=1" })],
    ["a protocol-relative path", message({ path: "//evil.example/thread" })],
    ["a badly encoded id", message({ path: "/env/%E0%A4%A" })],
    ["a blank id", message({ path: "/env/%20" })],
    ["a non-string path", message({ path: 42 })],
    ["another message type", message({ type: "t3code:open-path" })],
    ["a string", "/env/thread"],
    ["null", null],
  ])("rejects %s", (_name, data) => {
    expect(parsePushAlertMessage(data)).toBeNull();
  });
});
