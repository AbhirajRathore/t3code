import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, WebPushError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { WebPushSettingsRow } from "./WebPushSettingsRow";

const VAPID_PUBLIC_KEY = "BPrimaryVapidKey";

const state = vi.hoisted(() => ({
  webPush: true,
  support: "supported" as string,
  active: false,
  listeners: new Set<() => void>(),
  configAtom: null as unknown,
  permissionAtom: null as unknown,
  enableWebPush: vi.fn(),
  disableWebPush: vi.fn(),
  readWebPushEndpoint: vi.fn(),
  forgetWebPushRegistration: vi.fn(),
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() => ({
    environmentId: "local",
    label: "Local",
    serverConfig: { environment: { capabilities: { webPush: state.webPush } } },
  })) as never,
}));
vi.mock(import("~/state/webPush"), () => ({
  webPushEnvironment: {
    config: (() => state.configAtom) as never,
    register: { label: "register", permissionAtom: () => state.permissionAtom } as never,
    unregister: { label: "unregister" } as never,
    sendTest: { label: "sendTest" } as never,
  },
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { label: string }) => state.commands[command.label]) as never,
}));
vi.mock(import("~/notifications/webPushClient"), async (original) => ({
  ...(await original()),
  readWebPushSupport: (() => state.support) as never,
  isWebPushActiveOnThisDevice: () => state.active,
  subscribeWebPushActive: (listener: () => void) => {
    state.listeners.add(listener);
    return () => void state.listeners.delete(listener);
  },
  enableWebPush: state.enableWebPush as never,
  disableWebPush: state.disableWebPush as never,
  readWebPushEndpoint: state.readWebPushEndpoint as never,
  forgetWebPushRegistration: state.forgetWebPushRegistration as never,
}));

const configAtom = Atom.make<AsyncResult.AsyncResult<{ vapidPublicKey: string }>>(
  AsyncResult.initial(true),
);

function setup({ webPush = true, support = "supported", active = false } = {}) {
  state.webPush = webPush;
  state.support = support;
  state.active = active;
  state.listeners.clear();
  state.configAtom = configAtom;
  state.permissionAtom = Atom.make(true);
  state.enableWebPush.mockReset();
  state.disableWebPush.mockReset();
  state.readWebPushEndpoint.mockReset();
  state.forgetWebPushRegistration.mockReset();
  state.commands = { register: vi.fn(), unregister: vi.fn(), sendTest: vi.fn() };
  const registry = AtomRegistry.make();
  return {
    registry,
    [Symbol.dispose]: () => registry.dispose(),
    setActive(next: boolean) {
      state.active = next;
      for (const listener of state.listeners) listener();
    },
  };
}

function renderRow(registry: AtomRegistry.AtomRegistry) {
  return render(
    <RegistryContext.Provider value={registry}>
      <WebPushSettingsRow />
    </RegistryContext.Provider>,
  );
}

describe("WebPushSettingsRow", () => {
  it("appears only when the primary environment sends Web Push", async () => {
    using withoutPush = setup({ webPush: false });
    await using hidden = await renderRow(withoutPush.registry);
    expect(hidden.getByRole("switch").query()).toBeNull();
    await hidden.unmount();

    using withPush = setup();
    await using shown = await renderRow(withPush.registry);
    await expect.element(shown.getByRole("switch", { name: "Phone notifications" })).toBeVisible();
  });

  it("explains a browser that cannot subscribe here and keeps the switch off", async () => {
    using test = setup({ support: "needs-home-screen" });
    await using screen = await renderRow(test.registry);

    await expect.element(screen.getByText(/Add to Home Screen/)).toBeVisible();
    await expect.element(screen.getByRole("switch")).toBeDisabled();
  });

  it("subscribes with the key loaded before the tap and reports each outcome", async () => {
    using test = setup();
    await using screen = await renderRow(test.registry);
    const toggle = screen.getByRole("switch", { name: "Phone notifications" });
    await expect.element(toggle).toBeDisabled();

    await act(() =>
      test.registry.set(configAtom, AsyncResult.success({ vapidPublicKey: VAPID_PUBLIC_KEY })),
    );
    let finish: (result: unknown) => void = () => {};
    state.enableWebPush.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await toggle.click();

    expect(state.enableWebPush).toHaveBeenCalledWith(
      expect.objectContaining({
        vapidPublicKey: VAPID_PUBLIC_KEY,
        appOrigin: window.location.origin,
        titles: {
          completed: "Thread completed",
          failed: "Thread failed",
          approval: "Approval needed",
          input: "Input needed",
        },
      }),
    );
    await expect.element(screen.getByText("Turning on notifications…")).toBeVisible();
    await expect.element(toggle).toBeDisabled();

    // The server refusing the subscription must fail the enable, not pass silently.
    const { register } = state.enableWebPush.mock.calls[0]![0] as {
      register: (input: unknown) => Promise<unknown>;
    };
    state.commands.register!.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("invalid-origin"))),
    );
    await expect(register({ endpoint: "https://web.push.apple.com/x" })).rejects.toThrow(
      "invalid-origin",
    );

    await act(() => finish({ _tag: "denied" }));
    await expect.element(screen.getByText(/Notifications are blocked for T3 Code/)).toBeVisible();
    await expect.element(toggle).not.toBeChecked();

    state.enableWebPush.mockResolvedValueOnce({ _tag: "failed", message: "push service down" });
    await toggle.click();
    await expect
      .element(screen.getByText("Could not turn on notifications: push service down"))
      .toBeVisible();
  });

  it("sends a test notification while on and turns off", async () => {
    using test = setup({ active: true });
    await using screen = await renderRow(test.registry);
    await act(() =>
      test.registry.set(configAtom, AsyncResult.success({ vapidPublicKey: VAPID_PUBLIC_KEY })),
    );
    state.readWebPushEndpoint.mockResolvedValue("https://web.push.apple.com/device");
    state.commands.sendTest!.mockResolvedValue(AsyncResult.success({ status: "rejected" }));

    await screen.getByRole("button", { name: "Send test notification" }).click();
    await expect
      .element(screen.getByText("The push service rejected the test notification."))
      .toBeVisible();
    expect(state.commands.sendTest).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("local"),
      input: expect.objectContaining({ endpoint: "https://web.push.apple.com/device" }),
    });

    state.disableWebPush.mockImplementationOnce(async () => {
      test.setActive(false);
      return { _tag: "disabled" };
    });
    await screen.getByRole("switch", { name: "Phone notifications" }).click();
    await expect.element(screen.getByRole("switch")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Send test notification" }).query()).toBeNull();
  });

  it("shows this page's own alerts again once the server no longer pushes here", async () => {
    using test = setup({ active: true });
    await using screen = await renderRow(test.registry);
    await act(() =>
      test.registry.set(configAtom, AsyncResult.success({ vapidPublicKey: VAPID_PUBLIC_KEY })),
    );
    state.readWebPushEndpoint.mockResolvedValue("https://web.push.apple.com/device");
    const sendTest = screen.getByRole("button", { name: "Send test notification" });

    state.commands.sendTest!.mockResolvedValueOnce(AsyncResult.success({ status: "rejected" }));
    await sendTest.click();
    await expect
      .element(screen.getByText("The push service rejected the test notification."))
      .toBeVisible();
    expect(state.forgetWebPushRegistration).not.toHaveBeenCalled();

    state.commands.sendTest!.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new WebPushError({ reason: "not-registered", message: "No subscription is registered." }),
        ),
      ),
    );
    await sendTest.click();
    await expect.element(screen.getByText(/Could not send a test notification/)).toBeVisible();
    expect(state.forgetWebPushRegistration).toHaveBeenCalledTimes(1);

    state.commands.sendTest!.mockResolvedValueOnce(AsyncResult.success({ status: "gone" }));
    await sendTest.click();
    await expect.element(screen.getByText(/push subscription has expired/)).toBeVisible();
    expect(state.forgetWebPushRegistration).toHaveBeenCalledTimes(2);
  });
});
