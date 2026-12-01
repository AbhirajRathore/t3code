import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { threadNotificationTag } from "@t3tools/shared/threadNotificationTag";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  buildWebPushPayload,
  resolveWebPushNotification,
  type ResolveWebPushNotificationInput,
  webPushThreadTarget,
} from "./webPushNotification.ts";

const ENVIRONMENT_ID = EnvironmentId.make("local");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const STARTED_AT = "2026-11-30T12:00:00.000Z";
const COMPLETED_AT = "2026-11-30T12:05:00.000Z";
const ms = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));
const NOW_MS = ms(COMPLETED_AT) + 100;

function thread(overrides: Partial<AgentAwarenessThread> = {}): AgentAwarenessThread {
  return {
    id: THREAD_ID,
    projectId: ProjectId.make("project-1"),
    title: "Fix the flaky test",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    creationSource: "web",
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: RUN_ID,
    latestRunCompletedAt: DateTime.makeUnsafe(COMPLETED_AT),
    activeRunId: null,
    hasActionableProposedPlan: false,
    updatedAt: DateTime.makeUnsafe(COMPLETED_AT),
    archivedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    snoozedAt: null,
    ...overrides,
  };
}

const resolve = (overrides: Partial<ResolveWebPushNotificationInput> = {}) =>
  resolveWebPushNotification({
    environmentId: ENVIRONMENT_ID,
    thread: thread(),
    project: { title: "Secret project" },
    alertsSinceMs: ms(STARTED_AT),
    nowMs: NOW_MS,
    storedKey: null,
    pendingCompletion: null,
    ...overrides,
  });

const request = (kind: "command" | "user_input", id = "request-1") => ({
  id: RuntimeRequestId.make(id),
  kind,
  createdAt: DateTime.makeUnsafe(COMPLETED_AT),
});

describe("resolveWebPushNotification", () => {
  it("holds a completion on first sight and notifies once the same run is still current", () => {
    const held = resolve();
    expect(held).toEqual({ _tag: "hold", key: "completed:run-1", dueAtMs: NOW_MS + 5_000 });
    const pendingCompletion = { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 };

    // Another update for the thread inside the window keeps the original deadline.
    expect(resolve({ nowMs: NOW_MS + 4_999, pendingCompletion })).toEqual({
      _tag: "hold",
      key: "completed:run-1",
      dueAtMs: NOW_MS + 5_000,
    });
    expect(resolve({ nowMs: NOW_MS + 5_000, pendingCompletion })).toEqual({
      _tag: "notify",
      key: "completed:run-1",
      outcome: "completed",
      threadId: THREAD_ID,
      threadTitle: "Fix the flaky test",
    });
  });

  it("starts a new hold when another run completed before the deadline", () => {
    const pendingCompletion = { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 };
    expect(
      resolve({
        thread: thread({ latestRunId: RunId.make("run-2") }),
        nowMs: NOW_MS + 6_000,
        pendingCompletion,
      }),
    ).toEqual({ _tag: "hold", key: "completed:run-2", dueAtMs: NOW_MS + 11_000 });
  });

  it("drops a held completion when the continuation is running", () => {
    const pendingCompletion = { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 };
    expect(
      resolve({
        thread: thread({
          status: "running",
          activityRunStatus: "running",
          activeRunId: RunId.make("run-2"),
        }),
        nowMs: NOW_MS + 5_000,
        pendingCompletion,
      }),
    ).toEqual({ _tag: "skip", clearPending: true });
  });

  it("never alerts for runs that finished before the server started", () => {
    for (const status of ["completed", "failed"] as const) {
      expect(resolve({ thread: thread({ status }), alertsSinceMs: ms(COMPLETED_AT) })).toEqual({
        _tag: "skip",
        clearPending: false,
      });
      expect(
        resolve({ thread: thread({ status }), alertsSinceMs: ms(COMPLETED_AT) - 1 })._tag,
      ).not.toBe("skip");
      expect(resolve({ thread: thread({ status, latestRunCompletedAt: null }) })._tag).toBe("skip");
    }
  });

  it("stays silent for a completion while the thread was snoozed", () => {
    const snoozedAt = DateTime.makeUnsafe(STARTED_AT);
    // The snooze ended before this check but covered the completion.
    const snoozedUntil = DateTime.makeUnsafe(ms(COMPLETED_AT) + 50);
    expect(resolve({ thread: thread({ snoozedAt, snoozedUntil }) })).toEqual({
      _tag: "skip",
      clearPending: false,
    });
    expect(
      resolve({
        thread: thread({ snoozedAt, snoozedUntil }),
        pendingCompletion: { key: "completed:run-1", dueAtMs: NOW_MS },
      }),
    ).toEqual({ _tag: "skip", clearPending: true });

    const expired = DateTime.makeUnsafe(ms(COMPLETED_AT) - 1);
    expect(resolve({ thread: thread({ snoozedAt, snoozedUntil: expired }) })._tag).toBe("hold");
  });

  it("still alerts a completion the thread was snoozed after", () => {
    // Snoozed during the hold: the run had already ended, so the snooze does not hide it.
    const snoozedAt = DateTime.makeUnsafe(ms(COMPLETED_AT) + 2_000);
    const snoozedUntil = DateTime.makeUnsafe(ms(COMPLETED_AT) + 3 * 3_600_000);
    expect(
      resolve({
        thread: thread({ snoozedAt, snoozedUntil }),
        nowMs: NOW_MS + 5_000,
        pendingCompletion: { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 },
      }),
    ).toMatchObject({ _tag: "notify", key: "completed:run-1" });
  });

  it("keeps a run's outcome when the thread settles as the run ends", () => {
    const settled = (overrides: Partial<AgentAwarenessThread> = {}) =>
      thread({ settledOverride: "settled", ...overrides });
    const pendingCompletion = { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 };
    // Settled during the hold: the held completion is confirmed at its deadline.
    expect(resolve({ thread: settled(), nowMs: NOW_MS + 1_000, pendingCompletion })).toEqual({
      _tag: "hold",
      key: "completed:run-1",
      dueAtMs: NOW_MS + 5_000,
    });
    expect(resolve({ thread: settled(), nowMs: NOW_MS + 9_000, pendingCompletion })).toMatchObject({
      _tag: "notify",
      key: "completed:run-1",
      outcome: "completed",
    });
    // Settled before the first check saw it: still a fresh outcome.
    expect(resolve({ thread: settled() })).toEqual({
      _tag: "hold",
      key: "completed:run-1",
      dueAtMs: NOW_MS + 5_000,
    });
    expect(resolve({ thread: settled({ status: "failed" }) })).toMatchObject({
      _tag: "notify",
      key: "failed:run-1",
    });
    // Settled well after the run ended: nothing to alert.
    for (const status of ["completed", "failed"] as const) {
      expect(resolve({ thread: settled({ status }), nowMs: ms(COMPLETED_AT) + 5_001 })).toEqual({
        _tag: "skip",
        clearPending: false,
      });
    }
    // A held completion of an earlier run is not revived by a settled later one.
    expect(
      resolve({
        thread: settled({ latestRunId: RunId.make("run-2") }),
        nowMs: ms(COMPLETED_AT) + 9_000,
        pendingCompletion,
      }),
    ).toEqual({ _tag: "skip", clearPending: true });
  });

  it("notifies a failure at once, even while snoozed", () => {
    const snoozedUntil = DateTime.makeUnsafe("2026-12-30T00:00:00.000Z");
    expect(resolve({ thread: thread({ status: "failed", snoozedUntil }) })).toEqual({
      _tag: "notify",
      key: "failed:run-1",
      outcome: "failed",
      threadId: THREAD_ID,
      threadTitle: "Fix the flaky test",
    });
  });

  it("notifies approval and input requests by request id", () => {
    const waiting = (kind: "command" | "user_input") =>
      thread({
        status: "waiting",
        activityRunStatus: "waiting",
        latestRunCompletedAt: null,
        pendingRuntimeRequest: request(kind),
      });
    expect(resolve({ thread: waiting("command") })).toMatchObject({
      _tag: "notify",
      key: "approval:request-1",
      outcome: "approval",
    });
    expect(resolve({ thread: waiting("user_input") })).toMatchObject({
      _tag: "notify",
      key: "input:request-1",
      outcome: "input",
    });
    // A request that arrives during a held completion replaces the completion.
    expect(
      resolve({
        thread: waiting("command"),
        pendingCompletion: { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 },
      }),
    ).toMatchObject({ _tag: "notify", key: "approval:request-1" });
  });

  it("skips a key that was already notified", () => {
    expect(
      resolve({
        storedKey: "completed:run-1",
        nowMs: NOW_MS + 5_000,
        pendingCompletion: { key: "completed:run-1", dueAtMs: NOW_MS + 5_000 },
      }),
    ).toEqual({ _tag: "skip", clearPending: true });
    expect(
      resolve({
        thread: thread({ status: "waiting", pendingRuntimeRequest: request("command") }),
        storedKey: "approval:request-1",
      }),
    ).toEqual({ _tag: "skip", clearPending: false });
    expect(
      resolve({
        thread: thread({
          status: "waiting",
          pendingRuntimeRequest: request("command", "request-2"),
        }),
        storedKey: "approval:request-1",
      }),
    ).toMatchObject({ _tag: "notify", key: "approval:request-2" });
  });

  it("skips phases that need no alert and clears any held completion", () => {
    const pendingCompletion = { key: "completed:run-1", dueAtMs: NOW_MS };
    const quiet = [
      thread({ status: "running", activityRunStatus: "running" }),
      thread({ status: "starting", activityRunStatus: "starting" }),
      thread({ status: "idle" }),
      thread({ status: "interrupted" }),
      // A stopped run is not a completion.
      thread({ latestRunStopRequested: true }),
      // Subagents and side chats alert through their top-level thread.
      thread({
        lineage: {
          rootThreadId: ThreadId.make("parent"),
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
        },
      }),
    ];
    for (const quietThread of quiet) {
      expect(resolve({ thread: quietThread, pendingCompletion })).toEqual({
        _tag: "skip",
        clearPending: true,
      });
      expect(resolve({ thread: quietThread })).toEqual({ _tag: "skip", clearPending: false });
    }
  });
});

describe("webPushThreadTarget", () => {
  it("encodes the web route and uses the in-page notification tag", () => {
    expect(webPushThreadTarget("local", "thread-1")).toEqual({
      path: "/local/thread-1",
      tag: "a2b39fc269b3cc54",
    });
    const target = webPushThreadTarget("env/1", "thread 1?#");
    expect(target.path).toBe("/env%2F1/thread%201%3F%23");
    expect(target.tag).toBe(threadNotificationTag("env/1", "thread 1?#"));
  });
});

describe("buildWebPushPayload", () => {
  const base = {
    outcome: "completed",
    threadTitle: "Fix the flaky test",
    path: "/local/thread-1",
    tag: "a2b39fc269b3cc54",
    titles: null,
    appOrigin: null,
  } as const;

  it("sends only the outcome label, thread title, outcome, path and tag", () => {
    expect(buildWebPushPayload(base)).toStrictEqual({
      notification: {
        title: "Thread completed",
        body: "Fix the flaky test",
        tag: "a2b39fc269b3cc54",
        silent: false,
      },
      t3: { outcome: "completed", path: "/local/thread-1" },
    });
  });

  it("adds Declarative Web Push with an absolute navigate URL when the origin is known", () => {
    expect(
      buildWebPushPayload({ ...base, outcome: "approval", appOrigin: "https://box.tail1.ts.net" }),
    ).toStrictEqual({
      web_push: 8030,
      notification: {
        title: "Approval needed",
        body: "Fix the flaky test",
        tag: "a2b39fc269b3cc54",
        silent: false,
        navigate: "https://box.tail1.ts.net/local/thread-1",
      },
      t3: { outcome: "approval", path: "/local/thread-1" },
    });
  });

  it("uses the client's translated titles, else English defaults", () => {
    const titles = {
      completed: "Thread terminé",
      failed: "Thread échoué",
      approval: "Approbation requise",
      input: "Réponse requise",
    };
    const defaults = {
      completed: "Thread completed",
      failed: "Thread failed",
      approval: "Approval needed",
      input: "Input needed",
    };
    for (const outcome of ["completed", "failed", "approval", "input"] as const) {
      expect(buildWebPushPayload({ ...base, outcome, titles }).notification.title).toBe(
        titles[outcome],
      );
      expect(buildWebPushPayload({ ...base, outcome }).notification.title).toBe(defaults[outcome]);
    }
  });

  it("clamps the body to 200 characters without splitting an emoji", () => {
    expect(buildWebPushPayload({ ...base, threadTitle: "a".repeat(250) }).notification.body).toBe(
      "a".repeat(200),
    );
    const body = buildWebPushPayload({ ...base, threadTitle: `${"a".repeat(199)}😀😀` })
      .notification.body;
    expect(body).toBe(`${"a".repeat(199)}😀`);
  });
});
