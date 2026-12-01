import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId, type WebPushOutcome } from "@t3tools/contracts";
import { threadNotificationTag } from "@t3tools/shared/threadNotificationTag";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { handOverAlert } from "../notifications/pushAlertHandoff";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
  webPushActive: false,
}));
const primaryEnvironmentIdAtom = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return Atom.make<string | null>(null).pipe(Atom.keepAlive);
});
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => subagentRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

vi.mock(import("../notifications/webPushClient"), async (original) => ({
  ...(await original()),
  isWebPushDeliveringHere: () => state.webPushActive,
}));
vi.mock(import("../state/primaryEnvironment"), async (original) => ({
  ...(await original()),
  primaryEnvironmentIdAtom: primaryEnvironmentIdAtom as never,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const subagentRequestsAtom = Atom.make<ReadonlyMap<string, string>>(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  pendingGuestMessageCount: 0,
  lastErrorClass: null as string | null,
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    pendingGuestMessageCount: input.pendingGuestMessageCount,
    lastErrorClass: input.lastErrorClass,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.webPushActive = false;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents completion notifications and sound as soon as the shell completes", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["Thread completed"]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it("leaves the primary environment's system notifications to Web Push but keeps their sound", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.webPushActive = true;
  registry.set(primaryEnvironmentIdAtom, "one");
  app.start();
  const completed = (turnId: string, completedAt: string) =>
    shell({ latestTurn: { turnId, state: "completed", completedAt } });
  const tags = () => TestNotification.sent.map(({ tag }) => tag);
  state.shells.set("one", completed("turn", "2026-09-13T07:00:01.000Z"));
  state.shells.set("two", completed("turn", "2026-09-13T07:00:01.000Z"));
  expect(tags()).toEqual([threadNotificationTag("two", "thread")]);
  expect(state.sound).toHaveBeenCalledTimes(2);

  // Turning push off on this device brings the primary's notifications back.
  state.webPushActive = false;
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completed("next", "2026-09-13T07:00:05.000Z"));
  expect(tags()).toEqual([
    threadNotificationTag("two", "thread"),
    threadNotificationTag("one", "thread"),
  ]);
});

it("keeps the primary environment's system notifications that Web Push does not send", async () => {
  await using app = setup();
  state.webPushActive = true;
  registry.set(primaryEnvironmentIdAtom, "one");
  app.start();
  // The task request below reaches the same thread in the other environment too.
  const titles = () =>
    TestNotification.sent
      .filter(({ tag }) => tag === threadNotificationTag("one", "thread"))
      .map(({ title }) => title);
  const failed = (lastErrorClass: string | null) =>
    shell({
      latestTurn: { turnId: "turn", state: "error", completedAt: "2026-09-13T07:00:01.000Z" },
      lastErrorClass,
    });

  // Pushed: the thread's own approval and question, and a failure.
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  state.shells.set("one", shell());
  state.shells.set("one", shell({ hasPendingUserInput: true, pendingRequestId: "request-2" }));
  state.shells.set("one", shell());
  state.shells.set("one", failed(null));
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  expect(titles()).toEqual([]);

  // Never pushed: a guest's message, a usage limit, and a task's request shown on its parent.
  state.shells.set("one", shell({ pendingGuestMessageCount: 1 }));
  state.shells.set("one", shell());
  state.shells.set("one", failed("usage_limit"));
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  registry.set(subagentRequestsAtom, new Map([["thread", "approval"]]));
  expect(titles()).toEqual(["Guest request", "Usage limit reached", "Approval needed"]);
});

it.each([
  { client: "desktop app", when: "at startup", bridge: {}, beforeGesture: 1 },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  },
);

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});

describe("alerts the push worker hands to the focused window", () => {
  const COMPLETED_AT = "2026-09-13T07:00:01.000Z";
  const completedShell = () =>
    shell({ latestTurn: { turnId: "turn", state: "completed", completedAt: COMPLETED_AT } });
  const handOver = (outcome: WebPushOutcome) =>
    handOverAlert({
      outcome,
      environmentId: EnvironmentId.make("one"),
      threadId: ThreadId.make("thread"),
      body: "Pushed title",
    });
  const toastTitles = () => state.toast.mock.calls.map(([toast]) => toast.title);

  // The primary server pushes this browser's alerts, so the page leaves them to the push.
  function pushing() {
    const app = setup();
    state.webPushActive = true;
    state.inApp = true;
    registry.set(primaryEnvironmentIdAtom, "one");
    return app;
  }

  it("shows an alert the page left to push once the window comes to the front", async () => {
    await using app = pushing();
    app.start();
    state.shells.set("one", completedShell());
    expect(state.toast).not.toHaveBeenCalled();
    expect(TestNotification.sent).toEqual([]);

    // The push comes seconds later, after the window came to the front.
    focused = true;
    handOver("completed");
    expect(toastTitles()).toEqual(["Thread completed"]);
    expect(state.toast.mock.calls[0]?.[0].description).toBe("Test thread");
    handOver("completed");
    expect(toastTitles()).toEqual(["Thread completed"]);
    expect(TestNotification.sent).toEqual([]);
  });

  it.each([
    ["in-app notifications are off", { inApp: false, viewing: false }],
    ["the thread is the one in view", { inApp: true, viewing: true }],
  ])("shows nothing when %s", async (_name, { inApp, viewing }) => {
    await using app = pushing();
    app.start();
    state.shells.set("one", completedShell());
    focused = true;
    state.inApp = inApp;
    if (viewing) app.openThread("one", "thread");
    handOver("completed");
    expect(state.toast).not.toHaveBeenCalled();
    expect(TestNotification.sent).toEqual([]);
  });

  it.each([
    ["it toasted", "other"],
    ["the thread was in view", "thread"],
  ])("does not repeat an alert the front window already dealt with (%s)", async (_name, viewed) => {
    await using app = pushing();
    focused = true;
    app.start();
    app.openThread("one", viewed);
    state.shells.set("one", completedShell());
    const shown = toastTitles();
    app.openThread("one", "other");
    handOver("completed");
    expect(toastTitles()).toEqual(shown);

    // The thread's next alert still shows when the page left it to push.
    focused = false;
    state.shells.set("one", shell({ hasPendingApprovals: true }));
    focused = true;
    handOver("approval");
    expect(toastTitles()).toEqual([...shown, "Approval needed"]);
  });

  it("does not repeat a handed-over alert when the page sees the change afterwards", async () => {
    await using app = pushing();
    focused = true;
    app.start();
    handOver("approval");
    state.shells.set("one", shell({ hasPendingApprovals: true }));
    expect(toastTitles()).toEqual(["Approval needed"]);
  });

  it("shows the thread's next alert of the same kind once the page caught up", async () => {
    await using app = pushing();
    focused = true;
    app.start();
    // Answered on another device before this page saw it, so the page never alerts for it.
    handOver("approval");
    state.shells.set("one", shell());
    state.shells.set("one", shell({ hasPendingApprovals: true, pendingRequestId: "request-2" }));
    expect(toastTitles()).toEqual(["Approval needed", "Approval needed"]);
  });

  it("does not repeat a wake completion handed over before its grace ended", async () => {
    await using app = pushing();
    using _timers = fakeTimers();
    const wake = (turnState: string, completedAt: string | null) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId: "wake", state: turnState, completedAt },
            }),
            latestRunBackgroundWake: true,
          },
        ],
      }),
    });
    focused = true;
    app.start();
    state.shells.set("one", wake("running", null));
    // The socket was down, so the push arrives before the page sees the wake finish.
    handOver("completed");
    state.shells.set("one", wake("completed", COMPLETED_AT));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(toastTitles()).toEqual(["Thread completed"]);
  });

  it("shows a system notification when the window left the front before the alert arrived", async () => {
    await using app = pushing();
    app.start();
    state.shells.set("one", completedShell());
    handOver("completed");
    expect(state.toast).not.toHaveBeenCalled();
    expect(TestNotification.sent.map(({ title, tag }) => [title, tag])).toEqual([
      ["Thread completed", threadNotificationTag("one", "thread")],
    ]);
  });
});
