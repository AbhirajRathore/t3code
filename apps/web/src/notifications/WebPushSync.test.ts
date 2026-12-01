import { EnvironmentId, type WebPushRegisterInput } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { WebPushSyncInput, WebPushSyncResult } from "./webPushClient";

const state = vi.hoisted(() => ({
  active: true,
  locale: "en",
  configRequests: [] as Array<unknown>,
}));
const client = vi.hoisted(() => ({
  registerWorker: vi.fn(async () => {}),
  sync: vi.fn(async (_input: WebPushSyncInput): Promise<WebPushSyncResult> => ({ _tag: "synced" })),
  whenLocaleReady: vi.fn(async () => {}),
  runCommand: vi.fn(async (..._args: Array<unknown>): Promise<unknown> => ({
    _tag: "Success",
    value: undefined,
  })),
}));
const atoms = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    primary: Atom.make<string | null>(null).pipe(Atom.keepAlive),
    serverConfig: Atom.family((_id: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive)),
    canRegister: Atom.family((_id: string) => Atom.make(true).pipe(Atom.keepAlive)),
    pushConfig: Atom.family((_id: string) =>
      Atom.make<AsyncResult.AsyncResult<{ readonly vapidPublicKey: string }>>(
        AsyncResult.initial(true),
      ).pipe(Atom.keepAlive),
    ),
  };
});

vi.mock(import("../state/primaryEnvironment"), () => ({
  primaryEnvironmentIdAtom: atoms.primary as never,
}));
vi.mock(
  import("../state/server"),
  () => ({ serverEnvironment: { configValueAtom: atoms.serverConfig } }) as never,
);
vi.mock(
  import("../state/webPush"),
  () =>
    ({
      webPushEnvironment: {
        config: (target: { readonly environmentId: string }) => {
          state.configRequests.push(target);
          return atoms.pushConfig(target.environmentId);
        },
        register: { permissionAtom: (environmentId: string) => atoms.canRegister(environmentId) },
      },
    }) as never,
);
vi.mock(
  import("./webPushClient"),
  () =>
    ({
      isWebPushActiveOnThisDevice: () => state.active,
      registerPushServiceWorker: client.registerWorker,
      syncWebPushSubscription: client.sync,
    }) as never,
);
vi.mock(import("../i18n/runtime"), () => ({ whenLocaleReady: client.whenLocaleReady }) as never);
vi.mock(import("../i18n/messages"), async (original) => {
  const actual = await original();
  return { ...actual, m: ((message: string) => `${state.locale}:${actual.m(message)}`) as never };
});
vi.mock(
  import("@t3tools/client-runtime/state/runtime"),
  () =>
    ({
      runAtomCommand: client.runCommand,
      squashAtomCommandFailure: (result: { readonly cause: unknown }) => result.cause,
    }) as never,
);

import { webPushEnvironment } from "../state/webPush";
import { bufferServiceWorkerMessages } from "./earlyServiceWorkerMessages";
import { subscribeHandedOverAlerts } from "./pushAlertHandoff";
import { startWebPushSync } from "./WebPushSync";

const ONE = EnvironmentId.make("one");
const TWO = EnvironmentId.make("two");
const APP_ORIGIN = "https://box.tail.ts.net";
const REGISTER_INPUT: WebPushRegisterInput = {
  endpoint: "https://web.push.apple.com/endpoint",
  keys: { p256dh: "p256dh-key", auth: "auth" },
};
const PUSH_SERVER = { environment: { capabilities: { webPush: true } } };
const OFFLINE: WebPushSyncResult = { _tag: "failed", message: "offline" };

let registry: AtomRegistry.AtomRegistry;
let serviceWorker: EventTarget;
let stop: () => void = () => {};
const router = { navigate: vi.fn(async (_options: { readonly href: string }) => {}) };

function start() {
  stop = startWebPushSync(registry, router as never);
}

/** The primary server answered with this push key. */
function serve(environmentId: EnvironmentId, vapidPublicKey: string) {
  registry.set(atoms.primary, environmentId);
  registry.set(atoms.serverConfig(environmentId), PUSH_SERVER);
  registry.set(atoms.pushConfig(environmentId), AsyncResult.success({ vapidPublicKey }));
}

function nextSync(): Promise<WebPushSyncInput> {
  const called = Promise.withResolvers<WebPushSyncInput>();
  client.sync.mockImplementationOnce(async (input) => {
    called.resolve(input);
    return { _tag: "synced" };
  });
  return called.promise;
}

/** Lets started renewals finish without moving the fake clock. */
function settle(): Promise<unknown> {
  return vi.advanceTimersByTimeAsync(0);
}

function renewedKeys(): Array<string> {
  return client.sync.mock.calls.map(([input]) => input.vapidPublicKey);
}

function tap(data: unknown) {
  serviceWorker.dispatchEvent(new MessageEvent("message", { data }));
}

beforeEach(() => {
  // Also drops queued one-off results and restores each mock's own implementation.
  vi.resetAllMocks();
  registry = AtomRegistry.make();
  state.active = true;
  state.locale = "en";
  state.configRequests = [];
  serviceWorker = new EventTarget();
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("window", { location: { origin: APP_ORIGIN } });
});

afterEach(() => {
  stop();
  stop = () => {};
  registry.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("startWebPushSync", () => {
  it("renews the subscription once per server key, titled in the UI language", async () => {
    const localeReady = Promise.withResolvers<void>();
    client.whenLocaleReady.mockReturnValueOnce(localeReady.promise);
    start();
    expect(client.registerWorker).toHaveBeenCalledOnce();

    const first = nextSync();
    serve(ONE, "key-a");
    expect(client.sync).not.toHaveBeenCalled();
    state.locale = "de";
    localeReady.resolve();
    expect(await first).toEqual({
      vapidPublicKey: "key-a",
      register: expect.any(Function),
      appOrigin: APP_ORIGIN,
      titles: {
        completed: "de:Thread completed",
        failed: "de:Thread failed",
        approval: "de:Approval needed",
        input: "de:Input needed",
      },
    });

    // The config answering again with the same key renews nothing.
    serve(ONE, "key-a");
    const rotated = nextSync();
    serve(ONE, "key-b");
    expect((await rotated).vapidPublicKey).toBe("key-b");
    const repaired = nextSync();
    serve(TWO, "key-b");
    await repaired;
    expect(client.sync).toHaveBeenCalledTimes(3);
  });

  it("registers with the primary environment and fails when the server refuses", async () => {
    start();
    const synced = nextSync();
    serve(ONE, "key-a");
    const { register } = await synced;

    await register(REGISTER_INPUT);
    expect(client.runCommand).toHaveBeenCalledExactlyOnceWith(
      registry,
      webPushEnvironment.register,
      { environmentId: ONE, input: REGISTER_INPUT },
      { reportFailure: false },
    );

    const refused = new Error("The app origin is not allowed.");
    client.runCommand.mockResolvedValueOnce({ _tag: "Failure", cause: refused });
    await expect(register(REGISTER_INPUT)).rejects.toBe(refused);
  });

  it("waits for a primary server that sends Web Push to a session allowed to register", async () => {
    start();
    registry.set(atoms.primary, ONE);
    registry.set(atoms.serverConfig(ONE), { environment: { capabilities: {} } });
    registry.set(atoms.canRegister(ONE), false);
    registry.set(atoms.pushConfig(ONE), AsyncResult.success({ vapidPublicKey: "key-a" }));
    expect(state.configRequests).toEqual([]);

    registry.set(atoms.serverConfig(ONE), PUSH_SERVER);
    expect(state.configRequests).toEqual([]);

    const synced = nextSync();
    registry.set(atoms.canRegister(ONE), true);
    expect((await synced).vapidPublicKey).toBe("key-a");
    expect(state.configRequests).toContainEqual({ environmentId: ONE, input: {} });
  });

  it("retries a failed renewal until it lands, then renews that key no more", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    client.sync.mockResolvedValueOnce(OFFLINE).mockResolvedValueOnce(OFFLINE);
    start();
    serve(ONE, "key-a");
    await settle();
    expect(client.sync).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "Could not renew this device's push subscription.",
      "offline",
    );

    // The same key arriving again while a retry waits does not renew early.
    serve(ONE, "key-a");
    await settle();
    expect(client.sync).toHaveBeenCalledOnce();

    await vi.advanceTimersToNextTimerAsync();
    expect(client.sync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersToNextTimerAsync();
    expect(client.sync).toHaveBeenCalledTimes(3);

    serve(ONE, "key-a");
    await vi.runAllTimersAsync();
    expect(renewedKeys()).toEqual(["key-a", "key-a", "key-a"]);
  });

  it("stops retrying after a few failures until the server key arrives again", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    client.sync.mockResolvedValue(OFFLINE);
    start();
    serve(ONE, "key-a");
    await vi.runAllTimersAsync();
    const attempts = client.sync.mock.calls.length;
    expect(attempts).toBeGreaterThan(2);
    expect(attempts).toBeLessThan(10);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(client.sync).toHaveBeenCalledTimes(attempts);

    // A reconnect sends the config again, which starts another round.
    client.sync.mockResolvedValue({ _tag: "synced" });
    serve(ONE, "key-a");
    await settle();
    expect(client.sync).toHaveBeenCalledTimes(attempts + 1);
  });

  it("starts another round when the server key arrives during the last attempt", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    client.sync.mockResolvedValue(OFFLINE);
    start();
    serve(ONE, "key-a");
    await vi.runAllTimersAsync();
    const attempts = client.sync.mock.calls.length;

    // Same budget again, but a reconnect lands while the last attempt is still running.
    client.sync.mockClear();
    const last = Promise.withResolvers<WebPushSyncResult>();
    let calls = 0;
    client.sync.mockImplementation(() => {
      calls += 1;
      return calls === attempts ? last.promise : Promise.resolve(OFFLINE);
    });
    serve(ONE, "key-b");
    for (let n = 1; n < attempts; n += 1) await vi.advanceTimersToNextTimerAsync();
    await settle();
    expect(client.sync).toHaveBeenCalledTimes(attempts);
    serve(ONE, "key-b");
    last.resolve(OFFLINE);
    await settle();
    await vi.advanceTimersToNextTimerAsync();
    expect(client.sync).toHaveBeenCalledTimes(attempts + 1);
  });

  it("starts another round when the server key arrives while the last attempt waits", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    client.sync.mockResolvedValue(OFFLINE);
    start();
    serve(ONE, "key-a");
    await vi.runAllTimersAsync();
    const attempts = client.sync.mock.calls.length;

    // Same budget again, but a reconnect lands during the wait before the last attempt.
    client.sync.mockClear();
    serve(ONE, "key-a");
    await settle();
    for (let n = 2; n < attempts; n += 1) await vi.advanceTimersToNextTimerAsync();
    expect(client.sync).toHaveBeenCalledTimes(attempts - 1);
    serve(ONE, "key-a");
    await settle();
    expect(client.sync).toHaveBeenCalledTimes(attempts - 1);
    await vi.advanceTimersToNextTimerAsync();
    expect(client.sync).toHaveBeenCalledTimes(attempts);
    await vi.advanceTimersToNextTimerAsync();
    expect(client.sync).toHaveBeenCalledTimes(attempts + 1);
  });

  it("runs one renewal at a time and then renews the newest key", async () => {
    vi.useFakeTimers();
    const running = Promise.withResolvers<WebPushSyncResult>();
    client.sync.mockReturnValueOnce(running.promise);
    start();
    serve(ONE, "key-a");
    await settle();
    expect(client.sync).toHaveBeenCalledOnce();

    // The session briefly loses the right to register, then the key rotates, mid-renewal.
    registry.set(atoms.canRegister(ONE), false);
    registry.set(atoms.canRegister(ONE), true);
    serve(ONE, "key-b");
    await settle();
    expect(client.sync).toHaveBeenCalledOnce();

    running.resolve({ _tag: "synced" });
    await vi.runAllTimersAsync();
    expect(renewedKeys()).toEqual(["key-a", "key-b"]);
  });

  it("drops a pending retry once the target changes", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    client.sync.mockResolvedValueOnce(OFFLINE).mockResolvedValueOnce(OFFLINE);
    start();
    serve(ONE, "key-a");
    await settle();

    // Losing the right to register leaves nothing to retry.
    registry.set(atoms.canRegister(ONE), false);
    await vi.runAllTimersAsync();
    expect(renewedKeys()).toEqual(["key-a"]);

    // Getting it back renews at once, and a rotated key does not wait for the old key's retry.
    registry.set(atoms.canRegister(ONE), true);
    await settle();
    serve(ONE, "key-b");
    await settle();
    expect(renewedKeys()).toEqual(["key-a", "key-a", "key-b"]);
    await vi.runAllTimersAsync();
    expect(renewedKeys()).toEqual(["key-a", "key-a", "key-b"]);
  });

  it("renews with the titles at hand when the UI language fails to load", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unavailable = new Error("The catalog did not load.");
    client.whenLocaleReady.mockRejectedValueOnce(unavailable);
    start();
    serve(ONE, "key-a");
    await settle();

    expect(warn).toHaveBeenCalledWith(
      "Could not load the UI language for push notification titles.",
      unavailable,
    );
    expect(client.sync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        vapidPublicKey: "key-a",
        titles: expect.objectContaining({ completed: "en:Thread completed" }),
      }),
    );
  });

  it("does not ask for the push key on a device that has not turned push on", () => {
    state.active = false;
    start();
    serve(ONE, "key-a");

    expect(client.registerWorker).toHaveBeenCalledOnce();
    expect(state.configRequests).toEqual([]);
    expect(client.whenLocaleReady).not.toHaveBeenCalled();
  });

  it("opens the thread of a tapped notification and ignores other messages", () => {
    start();
    tap({ type: "t3code:open-path", path: "/one/thread-1" });
    tap({ type: "t3code:open-path", path: "//attacker.example/one" });
    tap({ type: "something-else", path: "/one/thread-2" });
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith({ href: "/one/thread-1" });

    stop();
    tap({ type: "t3code:open-path", path: "/one/thread-1" });
    expect(router.navigate).toHaveBeenCalledOnce();
  });

  it("opens the thread of a tap that arrived before it started", () => {
    // Bootstrap listens first: a tap that launches the app posts before the app chunk loads.
    bufferServiceWorkerMessages();
    tap({ type: "t3code:open-path", path: "/one/thread-0" });
    tap({ type: "t3code:open-path", path: "/one/thread-1" });
    tap({ type: "something-else", path: "/one/thread-2" });
    start();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith({ href: "/one/thread-1" });

    tap({ type: "t3code:open-path", path: "/one/thread-3" });
    expect(router.navigate).toHaveBeenCalledTimes(2);
    expect(router.navigate).toHaveBeenLastCalledWith({ href: "/one/thread-3" });
  });

  it("passes on alerts the push worker left to this page, including ones from before it started", () => {
    const alerts: Array<unknown> = [];
    const unsubscribe = subscribeHandedOverAlerts((alert) => alerts.push(alert));
    const alert = (threadId: string) => ({
      type: "t3code:push-alert",
      outcome: "completed",
      path: `/one/${threadId}`,
      body: "Fix the login flow",
    });
    const handedOver = (threadId: string) => ({
      outcome: "completed",
      environmentId: ONE,
      threadId,
      body: "Fix the login flow",
    });
    try {
      bufferServiceWorkerMessages();
      tap(alert("thread-0"));
      start();
      tap(alert("thread-1"));
      tap({ ...alert("thread-2"), outcome: "test" });
      tap({ ...alert("thread-3"), type: "something-else" });
      expect(alerts).toEqual([handedOver("thread-0"), handedOver("thread-1")]);
      expect(router.navigate).not.toHaveBeenCalled();

      stop();
      tap(alert("thread-4"));
      expect(alerts).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });

  it("does nothing on a page that cannot run a service worker", () => {
    vi.stubGlobal("navigator", {});
    start();
    serve(ONE, "key-a");

    expect(client.registerWorker).not.toHaveBeenCalled();
    expect(state.configRequests).toEqual([]);
  });
});
