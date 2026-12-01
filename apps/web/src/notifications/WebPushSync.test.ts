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
import { startWebPushSync } from "./WebPushSync";

const ONE = EnvironmentId.make("one");
const TWO = EnvironmentId.make("two");
const APP_ORIGIN = "https://box.tail.ts.net";
const REGISTER_INPUT: WebPushRegisterInput = {
  endpoint: "https://web.push.apple.com/endpoint",
  keys: { p256dh: "p256dh-key", auth: "auth" },
};
const PUSH_SERVER = { environment: { capabilities: { webPush: true } } };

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

function tap(data: unknown) {
  serviceWorker.dispatchEvent(new MessageEvent("message", { data }));
}

beforeEach(() => {
  vi.clearAllMocks();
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

  it("does nothing on a page that cannot run a service worker", () => {
    vi.stubGlobal("navigator", {});
    start();
    serve(ONE, "key-a");

    expect(client.registerWorker).not.toHaveBeenCalled();
    expect(state.configRequests).toEqual([]);
  });
});
