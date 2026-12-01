import {
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthSessionId,
  EnvironmentId,
  EventId,
  NodeId,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type WebPushError,
  type WebPushRegisterInput,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { threadNotificationTag } from "@t3tools/shared/threadNotificationTag";
import { describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WebPushSubscriptions from "../persistence/WebPushSubscriptions.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { encodeBase64Url, generateVapidKeyPair } from "./webPushCrypto.ts";
import * as WebPush from "./WebPush.ts";
import * as WebPushSender from "./WebPushSender.ts";
import { WebPushVapidKeys } from "./WebPushVapidKeys.ts";

const NOW_ISO = "2026-11-30T12:00:00.000Z";
const NOW = DateTime.makeUnsafe(NOW_ISO);
const COMPLETED_AT = DateTime.makeUnsafe("2026-11-30T12:05:00.000Z");
const HOUR_MS = 3_600_000;
/** A time this far after NOW, which the TestClock starts at. */
const at = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);
const VAPID_PUBLIC_KEY = generateVapidKeyPair().publicKey;
// Any valid P-256 point works as a browser key here; nothing is encrypted.
const KEYS = {
  p256dh: generateVapidKeyPair().publicKey,
  auth: encodeBase64Url(new Uint8Array(16)),
};
const ENDPOINT_A = "https://web.push.apple.com/device-a";
const ENDPOINT_B = "https://web.push.apple.com/device-b";
const SESSION_A = AuthSessionId.make("session-a");
const SESSION_B = AuthSessionId.make("session-b");
const THREAD_ID = ThreadId.make("thread-1");
const PARENT_ID = ThreadId.make("parent");
const PROJECT_ID = ProjectId.make("project-1");
const TAG = threadNotificationTag("local", "thread-1");
const DELIVERED: WebPushSender.WebPushSendOutcome = { _tag: "delivered", status: 201 };
const UNAVAILABLE: WebPushSender.WebPushSendOutcome = {
  _tag: "retryable",
  status: 503,
  retryAfterMs: null,
};
const GONE: WebPushSender.WebPushSendOutcome = { _tag: "gone", status: 410 };

function thread(overrides: Partial<AgentAwarenessThread> = {}): AgentAwarenessThread {
  const id = overrides.id ?? THREAD_ID;
  return {
    id,
    projectId: PROJECT_ID,
    title: "Fix the flaky test",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    creationSource: "web",
    status: "failed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: RunId.make("run-1"),
    latestRunCompletedAt: COMPLETED_AT,
    activeRunId: null,
    hasActionableProposedPlan: false,
    updatedAt: COMPLETED_AT,
    archivedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    snoozedAt: null,
    ...overrides,
  };
}

function subagent(
  id: string,
  parentId: ThreadId,
  request: AgentAwarenessThread["pendingRuntimeRequest"],
): AgentAwarenessThread {
  return thread({
    id: ThreadId.make(id),
    title: "Child",
    lineage: {
      rootThreadId: PARENT_ID,
      parentThreadId: parentId,
      relationshipToParent: "subagent",
    },
    creationSource: "mcp",
    status: "waiting",
    activityRunStatus: "running",
    latestRunCompletedAt: null,
    pendingRuntimeRequest: request,
  });
}

function session(
  sessionId: AuthSessionId,
  overrides: Partial<AuthSessions.AuthSessionRecord> = {},
): AuthSessions.AuthSessionRecord {
  return {
    sessionId,
    subject: "browser",
    scopes: [AuthOrchestrationReadScope],
    method: "browser-session-cookie",
    client: {
      label: null,
      ipAddress: null,
      userAgent: null,
      deviceType: "mobile",
      os: null,
      browser: null,
    },
    issuedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe("2026-12-30T00:00:00.000Z"),
    lastConnectedAt: null,
    revokedAt: null,
    ...overrides,
  };
}

/** An event that can change a thread's user wait, so the relay's filter lets it through. */
function waitEvent(threadId: ThreadId): OrchestrationV2DomainEvent {
  const runId = RunId.make("run-1");
  return {
    id: EventId.make(`event-${threadId}`),
    type: "turn-item.updated",
    threadId,
    runId,
    occurredAt: NOW,
    payload: {
      id: TurnItemId.make(`item-${threadId}`),
      threadId,
      runId,
      nodeId: NodeId.make("node-1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Code",
      startedAt: NOW,
      completedAt: null,
      updatedAt: NOW,
      type: "secret_request",
      label: "Code",
      reason: "The agent needs a code.",
      secretStatus: "pending",
    },
  };
}

const registration = (
  endpoint: string,
  extra: Partial<WebPushRegisterInput> = {},
): WebPushRegisterInput => ({ endpoint, keys: KEYS, ...extra });

const makeHarness = Effect.fnUntraced(function* (
  options: {
    /** The clock the service reads and sleeps with; the TestClock when absent. */
    readonly clock?: Clock.Clock;
  } = {},
) {
  yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
  const threads = new Map<ThreadId, AgentAwarenessThread>();
  const threadTags = new Map<ThreadId, ReadonlyArray<string>>();
  const delegatedFrom = new Map<ThreadId, OrchestrationV2DelegatedFrom | null>();
  let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
  const threadReads: ThreadId[] = [];
  const failingThreads = new Set<ThreadId>();
  const sessions = new Map([
    [SESSION_A, session(SESSION_A)],
    [SESSION_B, session(SESSION_B)],
  ]);
  const sent: WebPushSender.WebPushSendInput[] = [];
  // An effect runs while the push is in flight, then answers.
  const responses: Array<
    WebPushSender.WebPushSendOutcome | Effect.Effect<WebPushSender.WebPushSendOutcome, WebPushError>
  > = [];
  // Runs as a session is read, so a test can change the database mid-check.
  let onSessionRead: (sessionId: AuthSessionId) => Effect.Effect<void, WebPushError> = () =>
    Effect.void;
  const sendCalls = yield* Queue.unbounded<void>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const eventPulls = yield* Queue.unbounded<void>();
  const sessionChanges = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
  const sessionPulls = yield* Queue.unbounded<void>();
  // Each pull means the previous element was handled.
  const pulled = <A>(queue: Queue.Queue<A>, pulls: Queue.Queue<void>) =>
    Stream.fromEffectRepeat(Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(queue))));

  const context = yield* Layer.build(
    Layer.mergeAll(
      WebPushSubscriptions.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      Layer.succeed(
        WebPushSender.WebPushSender,
        WebPushSender.WebPushSender.of({
          send: (input) =>
            Effect.suspend(() => {
              sent.push(input);
              const response = responses.shift() ?? DELIVERED;
              return Effect.isEffect(response) ? Effect.orDie(response) : Effect.succeed(response);
            }).pipe(Effect.tap(() => Queue.offer(sendCalls, undefined))),
        }),
      ),
      Layer.succeed(
        WebPushVapidKeys,
        WebPushVapidKeys.of({
          publicKey: VAPID_PUBLIC_KEY,
          subject: "mailto:t3code-web-push@example.com",
          authorizationFor: () => Effect.die("unused"),
        }),
      ),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getAgentAwarenessSnapshot: (threadId) =>
          Effect.suspend(() => {
            if (threadId === undefined) return Effect.die("unused full snapshot");
            threadReads.push(threadId);
            if (failingThreads.has(threadId)) return Effect.die("projection read failed");
            const found = threads.get(threadId);
            return Effect.succeed({ snapshotSequence: 1, threads: found ? [found] : [] });
          }),
        // Only tags and delegatedFrom are read from the shell.
        getThreadShell: (threadId) =>
          Effect.sync(() =>
            threads.has(threadId)
              ? ({
                  tags: threadTags.get(threadId) ?? [],
                  delegatedFrom: delegatedFrom.get(threadId),
                } as unknown as OrchestrationV2ThreadShell)
              : null,
          ),
        streamDomainEvents: pulled(events, eventPulls),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getById: () =>
          Effect.succeedSome({
            id: PROJECT_ID,
            title: "Secret project",
            workspaceRoot: "/workspace",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          }),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
      }),
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "web-push-test",
        legacyCookieName: undefined,
        streamChanges: pulled(sessionChanges, sessionPulls),
      }),
      Layer.mock(AuthSessions.AuthSessionRepository)({
        getById: ({ sessionId }) =>
          onSessionRead(sessionId).pipe(
            Effect.orDie,
            Effect.andThen(Effect.sync(() => Option.fromUndefinedOr(sessions.get(sessionId)))),
          ),
      }),
      Layer.mock(ServerSettingsModule.ServerSettingsService)({
        getSettings: Effect.sync(() => settings),
      }),
    ),
  );
  const withClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    options.clock === undefined
      ? effect
      : Effect.provideService(effect, Clock.Clock, options.clock);
  const repository = Context.get(context, WebPushSubscriptions.WebPushSubscriptionRepository);
  // Only the service's reads fail; the test's own go through.
  let failingListAlls = 0;
  const serviceContext = Context.add(
    context,
    WebPushSubscriptions.WebPushSubscriptionRepository,
    WebPushSubscriptions.WebPushSubscriptionRepository.of({
      ...repository,
      listAll: () =>
        Effect.suspend(() => {
          if (failingListAlls === 0) return repository.listAll();
          failingListAlls -= 1;
          return Effect.fail(new PersistenceSqlError({ operation: "test:listAll" }));
        }),
    }),
  );
  const webPush = yield* Effect.provideContext(WebPush.make, serviceContext).pipe(withClock);

  return {
    webPush,
    repository,
    threads,
    threadTags,
    delegatedFrom,
    setSettings: (patch: Partial<ServerSettings>) => {
      settings = { ...settings, ...patch };
    },
    threadReads,
    failingThreads,
    sessions,
    setOnSessionRead: (hook: typeof onSessionRead) => {
      onSessionRead = hook;
    },
    failNextListAll: () => {
      failingListAlls += 1;
    },
    sent,
    responses,
    /** Starts, and returns once the startup sweep has run and both streams are listening. */
    start: webPush
      .start()
      .pipe(
        withClock,
        Effect.andThen(Queue.take(eventPulls)),
        Effect.andThen(Queue.take(sessionPulls)),
      ),
    emit: (threadId: ThreadId) =>
      Queue.offer(events, waitEvent(threadId)).pipe(Effect.andThen(Queue.take(eventPulls))),
    removeSession: (sessionId: AuthSessionId) =>
      Queue.offer(sessionChanges, { type: "clientRemoved", sessionId }).pipe(
        Effect.andThen(Queue.take(sessionPulls)),
      ),
    nextSend: Queue.take(sendCalls),
    endpoints: repository
      .listAll()
      .pipe(Effect.map((rows) => rows.map((row) => row.endpoint).toSorted())),
  };
});

/** Runs `effect` the first time `sessionId` is read, then nothing. */
const onFirstRead = (sessionId: AuthSessionId, effect: Effect.Effect<void, WebPushError>) => {
  let pending = true;
  return (read: AuthSessionId) =>
    Effect.suspend(() => {
      if (read !== sessionId || !pending) return Effect.void;
      pending = false;
      return effect;
    });
};

const errorReason = <A, R>(effect: Effect.Effect<A, { readonly reason: string }, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("WebPush.register", () => {
  it.effect("rejects unsupported endpoints, unusable keys and non-HTTPS origins", () =>
    Effect.gen(function* () {
      const { webPush, endpoints } = yield* makeHarness();
      expect(
        yield* errorReason(
          webPush.register(SESSION_A, registration("https://push.example.com/device")),
        ),
      ).toBe("invalid-endpoint");
      expect(
        yield* errorReason(
          webPush.register(SESSION_A, {
            endpoint: ENDPOINT_A,
            keys: { p256dh: KEYS.p256dh, auth: "too-short" },
          }),
        ),
      ).toBe("invalid-keys");
      expect(
        yield* errorReason(
          webPush.register(
            SESSION_A,
            registration(ENDPOINT_A, { appOrigin: "http://box.tail1.ts.net" }),
          ),
        ),
      ).toBe("invalid-origin");
      expect(yield* endpoints).toEqual([]);
    }),
  );

  it.effect("binds the subscription to the caller's session and the current VAPID key", () =>
    Effect.gen(function* () {
      const { webPush, repository } = yield* makeHarness();
      const titles = {
        completed: "Fertig",
        failed: "Fehlgeschlagen",
        approval: "Freigabe nötig",
        input: "Eingabe nötig",
      };
      expect(yield* webPush.getConfig).toEqual({ vapidPublicKey: VAPID_PUBLIC_KEY });

      yield* webPush.register(
        SESSION_A,
        registration(ENDPOINT_A, { appOrigin: "https://box.tail1.ts.net", titles }),
      );
      expect(Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A))).toMatchObject({
        p256dh: KEYS.p256dh,
        auth: KEYS.auth,
        authSessionId: SESSION_A,
        vapidPublicKey: VAPID_PUBLIC_KEY,
        appOrigin: "https://box.tail1.ts.net",
        titles,
      });

      // The same browser signed in again moves to the new session.
      yield* webPush.register(SESSION_B, registration(ENDPOINT_A));
      expect(Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A))).toMatchObject({
        authSessionId: SESSION_B,
        appOrigin: null,
        titles: null,
      });
    }),
  );
});

describe("WebPush.unregister", () => {
  it.effect("removes the endpoint and ignores one that is not registered", () =>
    Effect.gen(function* () {
      const { webPush, endpoints } = yield* makeHarness();
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      yield* webPush.register(SESSION_A, registration(ENDPOINT_B));
      yield* webPush.unregister(SESSION_A, { endpoint: ENDPOINT_A });
      yield* webPush.unregister(SESSION_A, {
        endpoint: "https://web.push.apple.com/never-registered",
      });
      expect(yield* endpoints).toEqual([ENDPOINT_B]);
    }),
  );

  it.effect("leaves a subscription another session registered", () =>
    Effect.gen(function* () {
      const { webPush, endpoints } = yield* makeHarness();
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      yield* webPush.unregister(SESSION_B, { endpoint: ENDPOINT_A });
      expect(yield* endpoints).toEqual([ENDPOINT_A]);
    }),
  );
});

describe("WebPush.sendTest", () => {
  const testInput = { endpoint: ENDPOINT_A, title: "T3 Code", body: "Notifications work." };

  it.effect("needs an endpoint the calling session registered", () =>
    Effect.gen(function* () {
      const { webPush, sent } = yield* makeHarness();
      expect(yield* errorReason(webPush.sendTest(SESSION_A, testInput))).toBe("not-registered");
      yield* webPush.register(SESSION_B, registration(ENDPOINT_A));
      expect(yield* errorReason(webPush.sendTest(SESSION_A, testInput))).toBe("not-registered");
      expect(sent).toEqual([]);
    }),
  );

  it.effect("sends the test payload and records the delivery", () =>
    Effect.gen(function* () {
      const { webPush, repository, sent } = yield* makeHarness();
      yield* webPush.register(
        SESSION_A,
        registration(ENDPOINT_A, { appOrigin: "https://box.tail1.ts.net" }),
      );
      expect(yield* webPush.sendTest(SESSION_A, testInput)).toEqual({
        status: "delivered",
        httpStatus: 201,
      });
      expect(sent.map((input) => input.payload)).toEqual([
        {
          web_push: 8030,
          notification: {
            title: "T3 Code",
            body: "Notifications work.",
            tag: "t3code-test",
            navigate: "https://box.tail1.ts.net/",
          },
          t3: { outcome: "test", path: "/" },
        },
      ]);
      expect(
        Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A)).lastSuccessAt,
      ).not.toBeNull();
    }),
  );

  it.effect("maps each outcome and deletes a subscription that is gone", () =>
    Effect.gen(function* () {
      const { webPush, repository, responses, sent, endpoints } = yield* makeHarness();
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));

      responses.push({ _tag: "rejected", status: 403, reason: "BadJwtToken" });
      expect(yield* webPush.sendTest(SESSION_A, testInput)).toEqual({
        status: "rejected",
        httpStatus: 403,
      });
      responses.push(UNAVAILABLE);
      expect(yield* webPush.sendTest(SESSION_A, testInput)).toEqual({
        status: "unreachable",
        httpStatus: 503,
      });
      responses.push({ _tag: "retryable", status: null, retryAfterMs: null });
      expect(yield* webPush.sendTest(SESSION_A, testInput)).toEqual({ status: "unreachable" });
      // A test is interactive: it reports at once instead of retrying.
      expect(sent).toHaveLength(3);
      expect(Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A)).failureCount).toBe(3);

      responses.push({ _tag: "gone", status: 410 });
      expect(yield* webPush.sendTest(SESSION_A, testInput)).toEqual({
        status: "gone",
        httpStatus: 410,
      });
      expect(yield* endpoints).toEqual([]);
    }),
  );
});

describe("WebPush notifications", () => {
  it.effect("holds a completion, notifies every subscription once and dedupes by stored key", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sent } = harness;
      yield* webPush.register(
        SESSION_A,
        registration(ENDPOINT_A, {
          titles: { completed: "Fertig", failed: "Fehler", approval: "Freigabe", input: "Eingabe" },
        }),
      );
      yield* webPush.register(
        SESSION_B,
        registration(ENDPOINT_B, { appOrigin: "https://box.tail1.ts.net" }),
      );
      harness.threads.set(THREAD_ID, thread({ status: "completed" }));
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      yield* TestClock.adjust("4999 millis");
      yield* webPush.drain;
      expect(sent).toEqual([]);

      yield* TestClock.adjust("1 millis");
      yield* webPush.drain;
      const byEndpoint = new Map(sent.map((input) => [input.subscription.endpoint, input]));
      expect(sent).toHaveLength(2);
      expect(byEndpoint.get(ENDPOINT_A)).toMatchObject({
        topic: TAG,
        payload: {
          notification: { title: "Fertig", body: "Fix the flaky test", tag: TAG, silent: false },
          t3: { outcome: "completed", path: "/local/thread-1" },
        },
      });
      expect(byEndpoint.get(ENDPOINT_B)?.payload).toEqual({
        web_push: 8030,
        notification: {
          title: "Thread completed",
          body: "Fix the flaky test",
          tag: TAG,
          silent: false,
          navigate: "https://box.tail1.ts.net/local/thread-1",
        },
        t3: { outcome: "completed", path: "/local/thread-1" },
      });
      expect(yield* repository.getThreadNotificationKey(THREAD_ID)).toEqual(
        Option.some("completed:run-1"),
      );

      yield* harness.emit(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* webPush.drain;
      expect(sent).toHaveLength(2);
    }),
  );

  it.effect("still pushes a completion when the thread settles during the hold", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      const completed = thread({ status: "completed", latestRunCompletedAt: at(1_000) });
      harness.threads.set(THREAD_ID, completed);
      yield* harness.start;

      yield* TestClock.adjust("1 second");
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      // A pull request merged during the run settles the thread just after it completes.
      yield* TestClock.adjust("300 millis");
      harness.threads.set(THREAD_ID, { ...completed, settledOverride: "settled" });
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent).toEqual([]);

      yield* TestClock.adjust("5 seconds");
      yield* harness.webPush.drain;
      expect(harness.sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "completed", path: "/local/thread-1" } },
      ]);
    }),
  );

  it.effect("still pushes when the hold timer wakes before the wall clock reaches it", () =>
    Effect.gen(function* () {
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      // Timers run on a monotonic clock, so one can fire while the wall clock reads a bit earlier.
      let lagMs = 0;
      const wallMs = () => testClock.currentTimeMillisUnsafe() - lagMs;
      const wallNanos = () => BigInt(wallMs()) * 1_000_000n;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: wallMs,
        currentTimeMillis: Effect.sync(wallMs),
        currentTimeNanosUnsafe: wallNanos,
        currentTimeNanos: Effect.sync(wallNanos),
        monotonicTimeNanosUnsafe: () => testClock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: testClock.monotonicTimeNanos,
        sleep: (duration) => testClock.sleep(duration),
      };
      const harness = yield* makeHarness({ clock });
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread({ status: "completed" }));
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      lagMs = 1;
      yield* testClock.adjust("5 seconds");
      yield* harness.webPush.drain;
      expect(harness.sent).toEqual([]);

      lagMs = 0;
      yield* testClock.adjust("1 millis");
      yield* harness.webPush.drain;
      expect(harness.sent).toHaveLength(1);
    }),
  );

  it.effect("does not push outcomes from while no device was subscribed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.threads.set(THREAD_ID, thread({ latestRunCompletedAt: at(1_000) }));
      yield* harness.start;
      yield* TestClock.adjust("3 hours");
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent).toEqual([]);

      harness.threads.set(
        THREAD_ID,
        thread({ latestRunId: RunId.make("run-2"), latestRunCompletedAt: at(3 * HOUR_MS + 1) }),
      );
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "failed" } },
      ]);
    }),
  );

  it.effect("keeps a thread the tag filter hides off the lock screen", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.setSettings({ hideTaggedThreads: true, hiddenThreadTags: [" private", ""] });
      harness.threadTags.set(THREAD_ID, ["private"]);
      harness.threads.set(THREAD_ID, thread());
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent).toEqual([]);
      // Spent like the app's own alert, so showing the thread again does not alert it late.
      expect(yield* harness.repository.getThreadNotificationKey(THREAD_ID)).toEqual(
        Option.some("failed:run-1"),
      );

      harness.setSettings({ hideTaggedThreads: false });
      yield* harness.emit(THREAD_ID);
      harness.threads.set(THREAD_ID, thread({ latestRunId: RunId.make("run-2") }));
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "failed" } },
      ]);
    }),
  );

  it.effect("hides a delegated task with the thread that delegated it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.setSettings({ hideTaggedThreads: true, hiddenThreadTags: ["private"] });
      harness.threadTags.set(PARENT_ID, ["private"]);
      harness.threads.set(PARENT_ID, thread({ id: PARENT_ID }));
      harness.threads.set(THREAD_ID, thread());
      harness.delegatedFrom.set(THREAD_ID, {
        environmentId: EnvironmentId.make("local"),
        threadId: PARENT_ID,
        title: "Parent",
      });
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent).toEqual([]);

      // Another environment's filter is not this server's to apply.
      harness.delegatedFrom.set(THREAD_ID, {
        environmentId: EnvironmentId.make("linked"),
        threadId: PARENT_ID,
        title: "Parent",
      });
      harness.threads.set(THREAD_ID, thread({ latestRunId: RunId.make("run-2") }));
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "failed" } },
      ]);
    }),
  );

  it.effect("does not repeat a notification whose key was stored before a restart", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      yield* harness.repository.setThreadNotificationKey({
        threadId: THREAD_ID,
        key: "failed:run-1",
        at: NOW,
      });
      harness.threads.set(THREAD_ID, thread());
      yield* harness.start;
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.threadReads).toEqual([THREAD_ID]);
      expect(harness.sent).toEqual([]);
    }),
  );

  it.effect("re-checks each subscription's session and VAPID key before sending", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sessions } = harness;
      const revoked = AuthSessionId.make("revoked");
      const expired = AuthSessionId.make("expired");
      const noScope = AuthSessionId.make("no-scope");
      const missing = AuthSessionId.make("missing");
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      for (const sessionId of [revoked, expired, noScope, missing]) {
        sessions.set(sessionId, session(sessionId));
        yield* webPush.register(sessionId, registration(`https://web.push.apple.com/${sessionId}`));
      }
      yield* harness.start;

      // Changes after the startup sweep: only the send-time check can catch them.
      sessions.set(revoked, session(revoked, { revokedAt: NOW }));
      sessions.set(expired, session(expired, { expiresAt: NOW }));
      sessions.set(noScope, session(noScope, { scopes: [AuthPreviewOperateScope] }));
      sessions.delete(missing);
      yield* repository.upsert({
        endpoint: ENDPOINT_B,
        ...KEYS,
        authSessionId: SESSION_A,
        vapidPublicKey: generateVapidKeyPair().publicKey,
        appOrigin: null,
        titles: null,
        at: NOW,
      });
      harness.threads.set(THREAD_ID, thread());

      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(harness.sent.map((input) => input.subscription.endpoint)).toEqual([ENDPOINT_A]);
      expect(yield* harness.endpoints).toEqual([ENDPOINT_A]);
    }),
  );

  it.effect("keeps an endpoint re-paired to a new session while its old row is checked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sessions } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      yield* harness.start;

      // The phone re-pairs: SESSION_A ends, and launch sync registers the same endpoint under
      // SESSION_B while the send still holds the SESSION_A row it listed.
      sessions.set(SESSION_A, session(SESSION_A, { revokedAt: NOW }));
      harness.setOnSessionRead(
        onFirstRead(SESSION_A, webPush.register(SESSION_B, registration(ENDPOINT_A))),
      );
      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;

      expect(harness.sent).toEqual([]);
      expect(Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A)).authSessionId).toBe(
        SESSION_B,
      );
    }),
  );

  it.effect("keeps an endpoint re-paired to a new session during the startup sweep", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sessions } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      sessions.set(SESSION_A, session(SESSION_A, { revokedAt: NOW }));
      harness.setOnSessionRead(
        onFirstRead(SESSION_A, webPush.register(SESSION_B, registration(ENDPOINT_A))),
      );

      yield* harness.start;
      expect(Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A)).authSessionId).toBe(
        SESSION_B,
      );
    }),
  );

  it.effect("keeps an endpoint re-registered with new keys while the old ones were gone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository } = harness;
      const newKeys = {
        p256dh: generateVapidKeyPair().publicKey,
        auth: encodeBase64Url(new Uint8Array(16).fill(1)),
      };
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      harness.responses.push(
        webPush
          .register(SESSION_A, registration(ENDPOINT_A, { keys: newKeys }))
          .pipe(Effect.as(GONE)),
      );
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(harness.sent).toHaveLength(1);
      expect(Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A))).toMatchObject(newKeys);
    }),
  );

  it.effect("sweeps undeliverable subscriptions at startup", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, sessions } = harness;
      const revoked = AuthSessionId.make("revoked");
      const expired = AuthSessionId.make("expired");
      sessions.set(revoked, session(revoked, { revokedAt: NOW }));
      sessions.set(expired, session(expired, { expiresAt: NOW }));
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      yield* webPush.register(revoked, registration("https://web.push.apple.com/revoked"));
      yield* webPush.register(expired, registration("https://web.push.apple.com/expired"));
      yield* webPush.register(
        AuthSessionId.make("missing"),
        registration("https://web.push.apple.com/missing"),
      );
      yield* harness.repository.upsert({
        endpoint: ENDPOINT_B,
        ...KEYS,
        authSessionId: SESSION_A,
        vapidPublicKey: generateVapidKeyPair().publicKey,
        appOrigin: null,
        titles: null,
        at: NOW,
      });

      yield* harness.start;
      expect(yield* harness.endpoints).toEqual([ENDPOINT_A]);
    }),
  );

  it.effect("drops a session's subscriptions when the session is removed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      yield* harness.webPush.register(SESSION_B, registration(ENDPOINT_B));
      yield* harness.start;
      yield* harness.removeSession(SESSION_B);
      expect(yield* harness.endpoints).toEqual([ENDPOINT_A]);
    }),
  );

  it.effect("skips events while nothing is subscribed, including after the last one is gone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, responses, threadReads } = harness;
      harness.threads.set(THREAD_ID, thread());
      yield* harness.start;
      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(threadReads).toEqual([]);

      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      responses.push({ _tag: "gone", status: 410 });
      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(threadReads).toEqual([THREAD_ID]);
      expect(harness.sent).toHaveLength(1);
      expect(yield* harness.endpoints).toEqual([]);

      harness.threads.set(THREAD_ID, thread({ latestRunId: RunId.make("run-2") }));
      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(threadReads).toEqual([THREAD_ID]);
    }),
  );

  it.effect("retries after 2 s, then after Retry-After capped at 60 s", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      harness.responses.push(UNAVAILABLE, {
        _tag: "retryable",
        status: 429,
        retryAfterMs: 120_000,
      });
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.nextSend;
      yield* TestClock.adjust("1999 millis");
      expect(sent).toHaveLength(1);
      yield* TestClock.adjust("1 millis");
      yield* harness.nextSend;
      yield* TestClock.adjust("59999 millis");
      expect(sent).toHaveLength(2);
      yield* TestClock.adjust("1 millis");
      yield* harness.nextSend;
      yield* webPush.drain;

      expect(sent).toHaveLength(3);
      const row = Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A));
      expect(row.failureCount).toBe(0);
      expect(row.lastSuccessAt).not.toBeNull();
    }),
  );

  it.effect("records a failure after the second retry and keeps the subscription", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      harness.responses.push(UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE);
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.nextSend;
      yield* TestClock.adjust("2 seconds");
      yield* harness.nextSend;
      yield* TestClock.adjust("7999 millis");
      expect(sent).toHaveLength(2);
      yield* TestClock.adjust("1 millis");
      yield* harness.nextSend;
      yield* webPush.drain;

      expect(sent).toHaveLength(3);
      const row = Option.getOrThrow(yield* repository.getByEndpoint(ENDPOINT_A));
      expect(row.failureCount).toBe(1);
      expect(row.lastSuccessAt).toBeNull();
    }),
  );

  it.effect("records a rejection without retrying", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      harness.responses.push({ _tag: "rejected", status: 400, reason: "BadDeviceToken" });
      yield* harness.start;
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      yield* TestClock.adjust("1 minute");
      yield* harness.webPush.drain;
      expect(harness.sent).toHaveLength(1);
      const row = Option.getOrThrow(yield* harness.repository.getByEndpoint(ENDPOINT_A));
      expect(row.failureCount).toBe(1);
    }),
  );

  it.effect("drops a retry once the device can no longer receive it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, sessions, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      harness.responses.push(UNAVAILABLE);
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.nextSend;
      sessions.set(SESSION_A, session(SESSION_A, { revokedAt: NOW }));
      yield* TestClock.adjust("2 seconds");
      yield* webPush.drain;

      expect(sent).toHaveLength(1);
      expect(yield* harness.endpoints).toEqual([]);
    }),
  );

  it.effect("drops a retry once the thread has a newer outcome under the same tag", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(
        THREAD_ID,
        thread({
          status: "waiting",
          activityRunStatus: "waiting",
          latestRunCompletedAt: null,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: NOW,
          },
        }),
      );
      harness.responses.push(UNAVAILABLE);
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.nextSend;
      // Answered in the app, then the run failed while the approval push waited to retry.
      harness.threads.set(THREAD_ID, thread({ latestRunId: RunId.make("run-2") }));
      yield* harness.emit(THREAD_ID);
      yield* harness.nextSend;
      yield* TestClock.adjust("2 seconds");
      yield* webPush.drain;

      expect(sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "approval" } },
        { t3: { outcome: "failed" } },
      ]);
      expect(sent).toHaveLength(2);
    }),
  );

  it.effect("tries an alert again when the devices could not be read", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(THREAD_ID, thread());
      yield* harness.start;

      harness.failNextListAll();
      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(sent).toEqual([]);
      expect(yield* repository.getThreadNotificationKey(THREAD_ID)).toEqual(Option.none());

      yield* harness.emit(THREAD_ID);
      yield* webPush.drain;
      expect(sent.map((input) => input.payload)).toMatchObject([{ t3: { outcome: "failed" } }]);
      expect(yield* repository.getThreadNotificationKey(THREAD_ID)).toEqual(
        Option.some("failed:run-1"),
      );
    }),
  );

  it.effect.each([
    { older: "drops", newer: "is hidden", retried: false },
    { older: "keeps", newer: "fails before it can go out", retried: true },
  ])("$older an older retry when the newer outcome $newer", ({ retried }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, sent } = harness;
      const other = ThreadId.make("thread-2");
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(
        THREAD_ID,
        thread({
          status: "waiting",
          activityRunStatus: "waiting",
          latestRunCompletedAt: null,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: NOW,
          },
        }),
      );
      harness.responses.push(UNAVAILABLE);
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      yield* harness.nextSend;
      if (retried) {
        harness.failNextListAll();
      } else {
        harness.setSettings({ hideTaggedThreads: true, hiddenThreadTags: ["private"] });
        harness.threadTags.set(THREAD_ID, ["private"]);
      }
      harness.threads.set(THREAD_ID, thread({ latestRunId: RunId.make("run-2") }));
      yield* harness.emit(THREAD_ID);
      // Threads are checked in order, so this alert going out means the one before was handled.
      harness.threads.set(other, thread({ id: other }));
      yield* harness.emit(other);
      yield* harness.nextSend;
      yield* TestClock.adjust("2 seconds");
      yield* webPush.drain;

      expect(sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "approval", path: "/local/thread-1" } },
        { t3: { outcome: "failed", path: "/local/thread-2" } },
        ...(retried ? [{ t3: { outcome: "approval", path: "/local/thread-1" } }] : []),
      ]);
      expect(sent).toHaveLength(retried ? 3 : 2);
    }),
  );

  it.effect("keeps an older alert that waited for a delivery slot behind a newer one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, sent } = harness;
      const devices = [1, 2, 3, 4, 5].map((n) => `https://web.push.apple.com/device-${n}`);
      for (const endpoint of devices) {
        yield* webPush.register(SESSION_A, registration(endpoint));
      }
      harness.threads.set(
        THREAD_ID,
        thread({
          status: "waiting",
          activityRunStatus: "waiting",
          latestRunCompletedAt: null,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: NOW,
          },
        }),
      );
      // Four devices hold every delivery slot while they wait to retry; the fifth waits for one.
      harness.responses.push(UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE);
      yield* harness.start;

      yield* harness.emit(THREAD_ID);
      for (let n = 0; n < 4; n += 1) yield* harness.nextSend;
      harness.threads.set(THREAD_ID, thread({ latestRunId: RunId.make("run-2") }));
      yield* harness.emit(THREAD_ID);
      for (let n = 0; n < 5; n += 1) yield* harness.nextSend;
      yield* TestClock.adjust("2 seconds");
      yield* webPush.drain;

      const outcomes = sent.map(
        (input) => (input.payload as { t3: { outcome: string } }).t3.outcome,
      );
      expect(outcomes).toEqual([...Array(4).fill("approval"), ...Array(5).fill("failed")]);
    }),
  );

  it.effect("drops a subagent's retry once its top-level thread has a newer alert", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(
        PARENT_ID,
        thread({ id: PARENT_ID, title: "Ship the release", status: "running" }),
      );
      const child = subagent("child", PARENT_ID, {
        id: RuntimeRequestId.make("child-request"),
        kind: "command",
        createdAt: NOW,
      });
      harness.threads.set(child.id, child);
      harness.responses.push(UNAVAILABLE);
      yield* harness.start;

      yield* harness.emit(child.id);
      yield* harness.nextSend;
      // The parent fails while the subagent's approval waits to retry under the parent's tag.
      harness.threads.set(PARENT_ID, thread({ id: PARENT_ID, title: "Ship the release" }));
      yield* harness.emit(PARENT_ID);
      yield* harness.nextSend;
      yield* TestClock.adjust("2 seconds");
      yield* webPush.drain;

      expect(sent.map((input) => input.payload)).toMatchObject([
        { t3: { outcome: "approval", path: "/local/parent" } },
        { t3: { outcome: "failed", path: "/local/parent" } },
      ]);
      expect(sent).toHaveLength(2);
    }),
  );

  it.effect("notifies a waiting subagent's top-level thread once per request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { webPush, repository, sent } = harness;
      yield* webPush.register(SESSION_A, registration(ENDPOINT_A));
      harness.threads.set(
        PARENT_ID,
        thread({ id: PARENT_ID, title: "Ship the release", status: "running" }),
      );
      const child = subagent("child", PARENT_ID, {
        id: RuntimeRequestId.make("child-request"),
        kind: "command",
        createdAt: NOW,
      });
      harness.threads.set(child.id, child);
      yield* harness.start;

      yield* harness.emit(child.id);
      yield* harness.emit(child.id);
      yield* webPush.drain;
      expect(sent.map((input) => input.payload)).toEqual([
        {
          notification: {
            title: "Approval needed",
            body: "Ship the release",
            tag: threadNotificationTag("local", "parent"),
            silent: false,
          },
          t3: { outcome: "approval", path: "/local/parent" },
        },
      ]);
      expect(yield* repository.getThreadNotificationKey(child.id)).toEqual(
        Option.some("approval:child-request"),
      );

      harness.threads.set(
        child.id,
        subagent("child", PARENT_ID, {
          id: RuntimeRequestId.make("child-question"),
          kind: "user_input",
          createdAt: NOW,
          userOnly: true,
        }),
      );
      yield* harness.emit(child.id);
      yield* webPush.drain;
      expect(sent).toHaveLength(2);
      expect(sent[1]?.payload).toMatchObject({
        notification: { title: "Input needed" },
        t3: { outcome: "input", path: "/local/parent" },
      });
    }),
  );

  it.effect("ignores a subagent whose parent chain loops", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      const request = { id: RuntimeRequestId.make("request"), kind: "command" as const };
      const first = subagent("first", ThreadId.make("second"), { ...request, createdAt: NOW });
      const second = subagent("second", first.id, { ...request, createdAt: NOW });
      harness.threads.set(first.id, first);
      harness.threads.set(second.id, second);
      yield* harness.start;
      yield* harness.emit(first.id);
      yield* harness.webPush.drain;
      expect(harness.threadReads).toEqual([first.id, second.id]);
      expect(harness.sent).toEqual([]);
    }),
  );

  it.effect("skips archived threads and keeps going after one thread fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.webPush.register(SESSION_A, registration(ENDPOINT_A));
      const broken = ThreadId.make("broken");
      const archived = ThreadId.make("archived");
      harness.failingThreads.add(broken);
      harness.threads.set(archived, thread({ id: archived, archivedAt: NOW }));
      harness.threads.set(THREAD_ID, thread());
      yield* harness.start;

      yield* harness.emit(broken);
      yield* harness.emit(archived);
      yield* harness.emit(THREAD_ID);
      yield* harness.webPush.drain;
      expect(harness.threadReads).toEqual([broken, archived, THREAD_ID]);
      expect(harness.sent.map((input) => input.payload)).toEqual([
        {
          notification: {
            title: "Thread failed",
            body: "Fix the flaky test",
            tag: TAG,
            silent: false,
          },
          t3: { outcome: "failed", path: "/local/thread-1" },
        },
      ]);
    }),
  );
});

describe("WebPush.layer", () => {
  const secretStore = (get: ServerSecretStore.ServerSecretStore["Service"]["get"]) =>
    Layer.succeed(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        get,
        set: () => Effect.void,
        create: () => Effect.void,
        getOrCreateRandom: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
      }),
    );
  const unreadable = secretStore((name) =>
    Effect.fail(new ServerSecretStore.SecretStoreReadError({ resource: name, cause: "disk" })),
  );
  // The fallback must not touch the services a running notifier needs.
  const getConfig = (secrets: Layer.Layer<ServerSecretStore.ServerSecretStore>) =>
    Effect.flatMap(WebPush.WebPush, (webPush) => webPush.getConfig).pipe(
      Effect.provide(
        WebPush.layer.pipe(
          Layer.provide(secrets),
          Layer.provide(Layer.orDie(SqlitePersistence.layerMemory)),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ServerEnvironment.ServerEnvironment)({}),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "web-push-test",
                legacyCookieName: undefined,
              }),
              Layer.mock(AuthSessions.AuthSessionRepository)({}),
              Layer.mock(ServerSettingsModule.ServerSettingsService)({}),
            ),
          ),
        ),
      ),
    );

  it.effect("serves the loaded VAPID key", () =>
    Effect.gen(function* () {
      const config = yield* getConfig(secretStore(() => Effect.succeedNone));
      expect(config.vapidPublicKey).toMatch(/^[\w-]{87}$/u);
    }),
  );

  it.effect("refuses every RPC when the key pair cannot be read", () =>
    Effect.gen(function* () {
      expect(yield* errorReason(getConfig(unreadable))).toBe("unavailable");
    }),
  );
});
