import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const IPHONE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
// iPadOS Safari asks for desktop sites by default and then reports itself as a Mac.
const MAC_SAFARI_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
const ENABLED_KEY = "t3code:web-push-enabled";
const APP_ORIGIN = "https://box.tail.ts.net";
const TITLES = {
  completed: "Fertig",
  failed: "Fehlgeschlagen",
  approval: "Freigabe nötig",
  input: "Eingabe nötig",
};

function serverKey(fill: number): Uint8Array<ArrayBuffer> {
  const key = new Uint8Array(65).fill(fill);
  key[0] = 0x04;
  return key;
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

const VAPID_KEY = serverKey(1);
const VAPID_PUBLIC_KEY = toBase64Url(VAPID_KEY);

function createStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
  };
}

function createPushManager(calls: Array<string>) {
  let created = 0;
  const pushManager = {
    current: null as ReturnType<typeof subscription> | null,
    getSubscription: vi.fn(async () => pushManager.current),
    subscribe: vi.fn(async (options: { readonly applicationServerKey: Uint8Array }) => {
      calls.push("subscribe");
      created += 1;
      pushManager.current = subscription(
        `https://web.push.apple.com/endpoint-${created}`,
        new Uint8Array(options.applicationServerKey),
      );
      return pushManager.current;
    }),
  };

  function subscription(endpoint: string, key: Uint8Array) {
    const value = {
      endpoint,
      options: { applicationServerKey: key.slice().buffer, userVisibleOnly: true },
      unsubscribe: vi.fn(async () => {
        if (pushManager.current === value) pushManager.current = null;
        return true;
      }),
      toJSON: () => ({
        endpoint,
        expirationTime: null,
        keys: { p256dh: "p256dh-key", auth: "auth" },
      }),
    };
    return value;
  }

  return { pushManager, subscription };
}

interface SetupOptions {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly standalone?: boolean;
  readonly displayModeStandalone?: boolean;
  readonly secure?: boolean;
  readonly electron?: boolean;
  readonly permission?: NotificationPermission;
  readonly permissionAnswer?: NotificationPermission;
  readonly storage?: ReturnType<typeof createStorage>;
}

async function setup(options: SetupOptions = {}) {
  vi.resetModules();
  const calls: Array<string> = [];
  const { pushManager, subscription } = createPushManager(calls);
  const registration = { pushManager };
  const serviceWorker = {
    register: vi.fn(async (_url: string, _options: object) => {
      calls.push("registerServiceWorker");
      return registration;
    }),
    ready: Promise.resolve(registration),
    getRegistration: vi.fn(async (_scope: string) => registration),
  };
  const notification = {
    permission: options.permission ?? "default",
    requestPermission: vi.fn(async () => {
      calls.push("requestPermission");
      notification.permission = options.permissionAnswer ?? "granted";
      return notification.permission;
    }),
  };
  const standalone = options.standalone ?? true;
  vi.stubGlobal("navigator", {
    userAgent: options.userAgent ?? IPHONE_USER_AGENT,
    platform: options.platform ?? "iPhone",
    maxTouchPoints: options.maxTouchPoints ?? 5,
    standalone,
    serviceWorker,
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(display-mode: standalone)" && (options.displayModeStandalone ?? false),
  }));
  vi.stubGlobal("isSecureContext", options.secure ?? true);
  vi.stubGlobal("PushManager", vi.fn());
  vi.stubGlobal("Notification", notification);
  const storage = options.storage ?? createStorage();
  vi.stubGlobal("localStorage", storage);
  if (options.electron) vi.stubGlobal("window", { desktopBridge: {} });
  const client = await import("./webPushClient");
  return { client, calls, pushManager, subscription, serviceWorker, notification, storage };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("readWebPushSupport", () => {
  it.each([
    ["an iPhone Safari tab", { standalone: false }, "needs-home-screen"],
    [
      "an iPad Safari tab that reports a Mac",
      { userAgent: MAC_SAFARI_USER_AGENT, platform: "MacIntel", standalone: false },
      "needs-home-screen",
    ],
    [
      "Safari on a Mac",
      {
        userAgent: MAC_SAFARI_USER_AGENT,
        platform: "MacIntel",
        maxTouchPoints: 0,
        standalone: false,
      },
      "supported",
    ],
    [
      "an installed app that only matches the display mode",
      { standalone: false, displayModeStandalone: true },
      "supported",
    ],
    ["a page over plain http", { secure: false }, "needs-https"],
  ] as const)("resolves %s", async (_name, options, expected) => {
    const { client } = await setup(options);
    expect(client.readWebPushSupport()).toBe(expected);
  });
});

describe("registerPushServiceWorker", () => {
  it("registers the push worker for the whole app", async () => {
    const { client, serviceWorker } = await setup();
    await client.registerPushServiceWorker();
    expect(serviceWorker.register).toHaveBeenCalledExactlyOnceWith("/push-sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
  });

  it.each([
    ["over plain http", { secure: false }],
    ["in Electron", { electron: true }],
  ])("does not register %s", async (_name, options) => {
    const { client, serviceWorker } = await setup(options);
    await client.registerPushServiceWorker();
    expect(serviceWorker.register).not.toHaveBeenCalled();
  });

  it("logs a failed registration instead of throwing", async () => {
    const { client, serviceWorker } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    serviceWorker.register.mockRejectedValueOnce(new Error("Bad MIME type."));
    await expect(client.registerPushServiceWorker()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("enableWebPush", () => {
  it("asks for permission before anything async, then subscribes and registers", async () => {
    const { client, calls, pushManager, storage } = await setup();
    const register = vi.fn(async (_input: unknown) => undefined);
    const onActiveChange = vi.fn();
    client.subscribeWebPushActive(onActiveChange);

    const pending = client.enableWebPush({
      vapidPublicKey: VAPID_PUBLIC_KEY,
      register,
      appOrigin: APP_ORIGIN,
      titles: TITLES,
    });
    // Safari only shows the prompt while the click's user activation is still current.
    expect(calls).toEqual(["requestPermission"]);

    await expect(pending).resolves.toEqual({ _tag: "enabled" });
    expect(pushManager.subscribe).toHaveBeenCalledExactlyOnceWith({
      userVisibleOnly: true,
      applicationServerKey: VAPID_KEY,
    });
    expect(register).toHaveBeenCalledExactlyOnceWith({
      endpoint: "https://web.push.apple.com/endpoint-1",
      keys: { p256dh: "p256dh-key", auth: "auth" },
      appOrigin: APP_ORIGIN,
      titles: TITLES,
    });
    expect(storage.values.get(ENABLED_KEY)).toBe("1");
    expect(client.isWebPushActiveOnThisDevice()).toBe(true);
    expect(onActiveChange).toHaveBeenCalledOnce();
  });

  it.each(["denied", "default"] as const)(
    "does not subscribe when the permission answer is %s",
    async (permissionAnswer) => {
      const { client, pushManager } = await setup({ permissionAnswer });
      const register = vi.fn(async (_input: unknown) => undefined);
      await expect(
        client.enableWebPush({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
      ).resolves.toEqual({ _tag: "denied" });
      expect(pushManager.subscribe).not.toHaveBeenCalled();
      expect(register).not.toHaveBeenCalled();
      expect(client.isWebPushActiveOnThisDevice()).toBe(false);
    },
  );

  it("stays off when the server refuses the subscription", async () => {
    const { client, storage } = await setup();
    const register = vi.fn(async (_input: unknown) => {
      throw new Error("invalid-endpoint");
    });
    await expect(
      client.enableWebPush({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
    ).resolves.toEqual({ _tag: "failed", message: "invalid-endpoint" });
    expect(storage.values.has(ENABLED_KEY)).toBe(false);
    expect(client.isWebPushActiveOnThisDevice()).toBe(false);
  });

  it("keeps the flag for the session when storage refuses writes", async () => {
    const storage = createStorage();
    storage.setItem.mockImplementation(() => {
      throw new DOMException("Storage is full.", "QuotaExceededError");
    });
    const { client } = await setup({ storage });
    const register = vi.fn(async (_input: unknown) => undefined);
    await client.enableWebPush({ vapidPublicKey: VAPID_PUBLIC_KEY, register });
    expect(client.isWebPushActiveOnThisDevice()).toBe(true);
    await expect(
      client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
    ).resolves.toEqual({ _tag: "synced" });
  });
});

describe("syncWebPushSubscription", () => {
  const enabledStorage = () => createStorage({ [ENABLED_KEY]: "1" });

  it("does nothing until push was turned on for this device", async () => {
    const { client, calls } = await setup({ permission: "granted" });
    const register = vi.fn(async (_input: unknown) => undefined);
    await expect(
      client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
    ).resolves.toEqual({ _tag: "inactive" });
    expect(calls).toEqual([]);
    expect(register).not.toHaveBeenCalled();
  });

  it("re-registers the current subscription when the server key is unchanged", async () => {
    const { client, pushManager, subscription } = await setup({
      permission: "granted",
      storage: enabledStorage(),
    });
    pushManager.current = subscription("https://web.push.apple.com/kept", VAPID_KEY);
    const register = vi.fn(async (_input: unknown) => undefined);
    await expect(
      client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
    ).resolves.toEqual({ _tag: "synced" });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledExactlyOnceWith({
      endpoint: "https://web.push.apple.com/kept",
      keys: { p256dh: "p256dh-key", auth: "auth" },
    });
  });

  it.each([
    ["the browser dropped the subscription", null],
    ["the server key changed", serverKey(2)],
  ])("subscribes again without a prompt when %s", async (_name, previousKey) => {
    const { client, calls, pushManager, subscription, notification } = await setup({
      permission: "granted",
      storage: enabledStorage(),
    });
    const previous = previousKey
      ? subscription("https://web.push.apple.com/old", previousKey)
      : null;
    pushManager.current = previous;
    const register = vi.fn(async (_input: unknown) => undefined);

    await expect(
      client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
    ).resolves.toEqual({ _tag: "synced" });

    if (previous) expect(previous.unsubscribe).toHaveBeenCalledOnce();
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(calls).toContain("subscribe");
    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: VAPID_KEY,
    });
    expect(register).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ endpoint: "https://web.push.apple.com/endpoint-1" }),
    );
  });

  it("stops when notification permission was revoked", async () => {
    const { client, pushManager } = await setup({
      permission: "denied",
      storage: enabledStorage(),
    });
    const register = vi.fn(async (_input: unknown) => undefined);
    await expect(
      client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register }),
    ).resolves.toEqual({ _tag: "denied" });
    expect(pushManager.getSubscription).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(client.isWebPushActiveOnThisDevice()).toBe(false);
  });
});

describe("isWebPushDeliveringHere", () => {
  it("holds only while this page's registration with the server is known to stand", async () => {
    const { client, pushManager, subscription } = await setup({
      permission: "granted",
      storage: createStorage({ [ENABLED_KEY]: "1" }),
    });
    pushManager.current = subscription("https://web.push.apple.com/kept", VAPID_KEY);
    const register = vi.fn(async (_input: unknown) => undefined);
    // Turned on in an earlier launch, but not yet renewed in this one.
    expect(client.isWebPushActiveOnThisDevice()).toBe(true);
    expect(client.isWebPushDeliveringHere()).toBe(false);

    await client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register });
    expect(client.isWebPushDeliveringHere()).toBe(true);

    register.mockRejectedValueOnce(new Error("offline"));
    await client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register });
    expect(client.isWebPushDeliveringHere()).toBe(false);

    // A retry that lands holds it again.
    await client.syncWebPushSubscription({ vapidPublicKey: VAPID_PUBLIC_KEY, register });
    expect(client.isWebPushDeliveringHere()).toBe(true);
    // The server reported the subscription gone.
    client.forgetWebPushRegistration();
    expect(client.isWebPushActiveOnThisDevice()).toBe(true);
    expect(client.isWebPushDeliveringHere()).toBe(false);
  });

  it("starts with turning push on and ends with turning it off", async () => {
    const { client } = await setup({ permission: "granted" });
    const register = vi.fn(async (_input: unknown) => undefined);
    await client.enableWebPush({ vapidPublicKey: VAPID_PUBLIC_KEY, register });
    expect(client.isWebPushDeliveringHere()).toBe(true);
    await client.disableWebPush({ unregister: vi.fn(async (_input: unknown) => undefined) });
    expect(client.isWebPushDeliveringHere()).toBe(false);
  });
});

describe("disableWebPush", () => {
  async function setupSubscribed() {
    const harness = await setup({
      permission: "granted",
      storage: createStorage({ [ENABLED_KEY]: "1" }),
    });
    const current = harness.subscription("https://web.push.apple.com/current", VAPID_KEY);
    harness.pushManager.current = current;
    return { ...harness, current };
  }

  it("unsubscribes, unregisters and clears the flag", async () => {
    const { client, current, storage } = await setupSubscribed();
    const onActiveChange = vi.fn();
    client.subscribeWebPushActive(onActiveChange);
    const unregister = vi.fn(async (_input: unknown) => undefined);

    await expect(client.disableWebPush({ unregister })).resolves.toEqual({ _tag: "disabled" });
    expect(current.unsubscribe).toHaveBeenCalledOnce();
    expect(unregister).toHaveBeenCalledExactlyOnceWith({
      endpoint: "https://web.push.apple.com/current",
    });
    expect(storage.values.has(ENABLED_KEY)).toBe(false);
    expect(client.isWebPushActiveOnThisDevice()).toBe(false);
    expect(onActiveChange).toHaveBeenCalledOnce();
  });

  it.each([
    ["unsubscribing fails", true, false, { _tag: "disabled" }],
    ["the server cannot be reached", false, true, { _tag: "disabled" }],
    ["both steps fail", true, true, { _tag: "failed", message: "offline" }],
  ] as const)("reports %s", async (_name, failUnsubscribe, failUnregister, expected) => {
    const { client, current, storage } = await setupSubscribed();
    if (failUnsubscribe) current.unsubscribe.mockRejectedValueOnce(new Error("unsubscribe"));
    const unregister = vi.fn(async (_input: unknown) => {
      if (failUnregister) throw new Error("offline");
    });
    await expect(client.disableWebPush({ unregister })).resolves.toEqual(expected);
    expect(storage.values.has(ENABLED_KEY)).toBe(false);
  });
});
