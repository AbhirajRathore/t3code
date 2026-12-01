import {
  type AuthSessionId,
  AuthOrchestrationReadScope,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type WebPushConfig,
  WebPushError,
  type WebPushOutcome,
  type WebPushRegisterInput,
  type WebPushSendTestInput,
  type WebPushSendTestResult,
  type WebPushUnregisterInput,
} from "@t3tools/contracts";
import { subagentAwaitsUser } from "@t3tools/shared/agentAwareness";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import type { WebPushSubscriptionRepositoryError } from "../persistence/Errors.ts";
import * as WebPushSubscriptions from "../persistence/WebPushSubscriptions.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  makeAgentAwarenessPublishWorker,
  shouldPublishAgentAwarenessEvent,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import {
  isAllowedPushEndpoint,
  normalizeAppOrigin,
  parseSubscriptionKeys,
} from "./webPushCrypto.ts";
import {
  buildWebPushPayload,
  resolveWebPushNotification,
  type WebPushPendingCompletion,
  webPushThreadTarget,
} from "./webPushNotification.ts";
import * as WebPushSender from "./WebPushSender.ts";
import * as WebPushVapidKeys from "./WebPushVapidKeys.ts";

const DELIVERY_CONCURRENCY = 4;
const RETRY_DELAYS_MS = [2_000, 8_000] as const;
const RETRY_AFTER_CAP_MS = 60_000;
const TEST_NOTIFICATION_TAG = "t3code-test";

export class WebPush extends Context.Service<
  WebPush,
  {
    readonly getConfig: Effect.Effect<WebPushConfig, WebPushError>;
    /** Stores the browser's subscription, bound to the session that registers it. */
    readonly register: (
      sessionId: AuthSessionId,
      input: WebPushRegisterInput,
    ) => Effect.Effect<void, WebPushError>;
    /** Removes the subscription only when the calling session registered it. */
    readonly unregister: (
      sessionId: AuthSessionId,
      input: WebPushUnregisterInput,
    ) => Effect.Effect<void, WebPushError>;
    /** Sends only to a subscription the calling session registered. */
    readonly sendTest: (
      sessionId: AuthSessionId,
      input: WebPushSendTestInput,
    ) => Effect.Effect<WebPushSendTestResult, WebPushError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Waits for queued thread checks and the deliveries they started. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/push/WebPush") {}

interface WebPushNotification {
  /** The thread whose stored key dedupes this notification. */
  readonly sourceThreadId: ThreadId;
  /** The listed thread the notification opens. */
  readonly threadId: ThreadId;
  readonly key: string;
  readonly outcome: WebPushOutcome;
  readonly threadTitle: string;
}

// The endpoint's path is a bearer capability, so logs carry the host only.
const hostOf = (endpoint: string) => URL.parse(endpoint)?.hostname || "unparseable";

function retryDelayMs(retry: number, retryAfterMs: number | null): number | null {
  const backoff = RETRY_DELAYS_MS[retry];
  if (backoff === undefined) return null;
  return retryAfterMs === null ? backoff : Math.min(retryAfterMs, RETRY_AFTER_CAP_MS);
}

function toSendTestResult(outcome: WebPushSender.WebPushSendOutcome): WebPushSendTestResult {
  const httpStatus = outcome.status === null ? {} : { httpStatus: outcome.status };
  switch (outcome._tag) {
    case "delivered":
    case "gone":
    case "rejected":
      return { status: outcome._tag, ...httpStatus };
    case "retryable":
      return { status: "unreachable", ...httpStatus };
  }
}

const storageError = (message: string) => (error: WebPushSubscriptionRepositoryError) =>
  Effect.logWarning(message, { error: error.message }).pipe(
    Effect.andThen(Effect.fail(new WebPushError({ reason: "storage", message }))),
  );

/** @public */
export const make = Effect.gen(function* () {
  const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
  const sender = yield* WebPushSender.WebPushSender;
  const vapidKeys = yield* WebPushVapidKeys.WebPushVapidKeys;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const sessions = yield* SessionStore.SessionStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const scope = yield* Effect.scope;
  // Outcomes from before the server started, or from while no device was subscribed (events are
  // skipped then, so nothing judged them), must not alert later as if they were new.
  let alertsSinceMs = yield* Clock.currentTimeMillis;
  const deliveries = yield* FiberSet.make<void>();
  const pendingCompletions = new Map<ThreadId, WebPushPendingCompletion>();
  // The deadline each thread's newest hold timer wakes at, until it fires. Timers run on a
  // monotonic clock that can fire a millisecond before the wall clock reaches the deadline.
  const armedHoldTimers = new Map<ThreadId, number>();

  // Unknown (null) never skips events; only a known zero does.
  let subscriptionCount: number | null = null;
  // Serialized so a slower count can't overwrite a newer one.
  const countLock = yield* Semaphore.make(1);
  const refreshSubscriptionCount = countLock.withPermits(1)(
    Effect.all([repository.count(), Clock.currentTimeMillis]).pipe(
      Effect.tap(([count, nowMs]) =>
        Effect.sync(() => {
          if (subscriptionCount === 0 && count > 0) alertsSinceMs = Math.max(alertsSinceMs, nowMs);
          subscriptionCount = count;
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => void (subscriptionCount = null)).pipe(
          Effect.andThen(
            Effect.logWarning("Failed to count Web Push subscriptions", { error: error.message }),
          ),
        ),
      ),
      Effect.asVoid,
    ),
  );

  // Every caller acts on a row it read earlier; a re-registration since then must survive.
  const removeSubscription = (subscription: WebPushSubscriptions.WebPushSubscriptionRecord) =>
    repository
      .removeIfUnchanged(subscription)
      .pipe(Effect.flatMap((removed) => (removed ? refreshSubscriptionCount : Effect.void)));

  /** The session must still read threads, and the browser must hold the current VAPID key. */
  const isDeliverable = Effect.fnUntraced(function* (
    subscription: WebPushSubscriptions.WebPushSubscriptionRecord,
  ) {
    if (subscription.vapidPublicKey !== vapidKeys.publicKey) return false;
    const session = yield* authSessions.getById({ sessionId: subscription.authSessionId });
    if (Option.isNone(session)) return false;
    const now = yield* DateTime.now;
    return (
      session.value.revokedAt === null &&
      DateTime.isGreaterThan(session.value.expiresAt, now) &&
      session.value.scopes.includes(AuthOrchestrationReadScope)
    );
  });

  // The newest alert per tag. Alerts for one thread, its subagents included, share a tag, and a
  // later push under it replaces the earlier one on the lock screen, so an older alert still
  // waiting for a slot or a retry must not go out after a newer one.
  let alertSequence = 0;
  const latestAlertByTag = new Map<string, number>();

  const sendWithRetries = Effect.fnUntraced(function* (
    subscription: WebPushSubscriptions.WebPushSubscriptionRecord,
    payload: unknown,
    topic: string,
    sequence: number,
  ) {
    const { endpoint } = subscription;
    const host = hostOf(endpoint);
    for (let retry = 0; ; retry += 1) {
      // Re-checked before every attempt, retries included: a revoked device or a rotated key must
      // stop receiving at once.
      if (!(yield* isDeliverable(subscription))) return yield* removeSubscription(subscription);
      // Checked last, with no wait before the send, so a newer alert cannot slip in between.
      if (latestAlertByTag.get(topic) !== sequence) return;
      const outcome = yield* sender.send({ subscription, payload, topic });
      switch (outcome._tag) {
        case "delivered":
          return yield* repository.markSuccess({ endpoint, at: yield* DateTime.now });
        case "gone":
          return yield* removeSubscription(subscription);
        case "rejected":
          yield* Effect.logWarning("Web Push notification rejected", {
            host,
            status: outcome.status,
            reason: outcome.reason,
          });
          return yield* repository.markFailure({ endpoint, at: yield* DateTime.now });
        case "retryable": {
          const delayMs = retryDelayMs(retry, outcome.retryAfterMs);
          if (delayMs === null) {
            yield* Effect.logWarning("Web Push notification undeliverable after retries", {
              host,
              status: outcome.status,
            });
            return yield* repository.markFailure({ endpoint, at: yield* DateTime.now });
          }
          yield* Effect.sleep(Duration.millis(delayMs));
        }
      }
    }
  });

  const deliver = Effect.fn("WebPush.deliver")(function* (
    subscription: WebPushSubscriptions.WebPushSubscriptionRecord,
    notification: WebPushNotification,
    target: { readonly path: string; readonly tag: string },
    sequence: number,
  ) {
    const payload = buildWebPushPayload({
      outcome: notification.outcome,
      threadTitle: notification.threadTitle,
      path: target.path,
      tag: target.tag,
      titles: subscription.titles,
      appOrigin: subscription.appOrigin,
    });
    yield* sendWithRetries(subscription, payload, target.tag, sequence);
  });

  // Like the app's own alerts, a thread the tag filter hides stays off the lock screen.
  const isHiddenByTag = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* serverSettings.getSettings;
    if (!settings.hideTaggedThreads) return false;
    // Tags are trimmed on write; trim hand-edited entries so " private" still matches.
    const hiddenTags = settings.hiddenThreadTags
      .map((tag) => tag.trim())
      .filter((tag) => tag !== "");
    if (hiddenTags.length === 0) return false;
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    // A delegated task is hidden with the thread that delegated it, as in the app. Its own tags
    // still count too, so the lock screen never shows more than the app does. A delegating thread
    // in another environment falls under that environment's filter, which this server cannot read.
    const seen = new Set<ThreadId>();
    let current: ThreadId | null = threadId;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const shell: OrchestrationV2ThreadShell | null = yield* threads.getThreadShell(current);
      if (shell === null) return false;
      const tags = shell.tags ?? [];
      if (hiddenTags.some((tag) => tags.includes(tag))) return true;
      const from: OrchestrationV2ThreadShell["delegatedFrom"] = shell.delegatedFrom;
      current = from != null && from.environmentId === environmentId ? from.threadId : null;
    }
    return false;
  });

  const notify = Effect.fn("WebPush.notify")(function* (notification: WebPushNotification) {
    // Read first: a failed read leaves the key unstored, so a later event retries.
    const hidden = yield* isHiddenByTag(notification.threadId);
    const subscriptions = hidden ? [] : yield* repository.listAll();
    // Stored before sending, so a restart mid-delivery never repeats the notification. A hidden
    // thread's outcome is spent too, as in the app, so unhiding it does not alert it late.
    yield* repository.setThreadNotificationKey({
      threadId: notification.sourceThreadId,
      key: notification.key,
      at: yield* DateTime.now,
    });
    const target = webPushThreadTarget(
      yield* serverEnvironment.getEnvironmentId,
      notification.threadId,
    );
    // The tag is taken only once the devices are read: an alert that fails before it can go out
    // must not stop older ones. A hidden outcome is never sent, yet it still stops them.
    const sequence = ++alertSequence;
    latestAlertByTag.set(target.tag, sequence);
    const settle = Effect.sync(() => {
      if (latestAlertByTag.get(target.tag) === sequence) latestAlertByTag.delete(target.tag);
    });
    if (subscriptions.length === 0) return yield* settle;
    yield* Effect.forEach(
      subscriptions,
      (subscription) =>
        deliver(subscription, notification, target, sequence).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Web Push delivery failed", {
              host: hostOf(subscription.endpoint),
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      { concurrency: DELIVERY_CONCURRENCY, discard: true },
    ).pipe(
      Effect.ensuring(settle),
      // Retries can wait a minute; the worker moves on to other threads meanwhile.
      FiberSet.run(deliveries),
    );
  });

  const readAwarenessThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  const findTopLevelThread = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current = child;
    while (
      current.lineage.relationshipToParent === "subagent" ||
      current.lineage.sideChat === true
    ) {
      const parentId = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      const parent = yield* readAwarenessThread(parentId);
      if (parent === null) return null;
      current = parent;
    }
    return isListedThreadLineage(current.lineage) && current.archivedAt === null ? current : null;
  });

  // A subagent's wait has no row of its own in the app, so it opens its top-level thread.
  const subagentNotification = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const request = child.pendingRuntimeRequest;
    if (request === null || !subagentAwaitsUser(child)) return null;
    const topLevel = yield* findTopLevelThread(child);
    if (topLevel === null) return null;
    const outcome: WebPushOutcome = request.kind === "user_input" ? "input" : "approval";
    const key = `${outcome}:${request.id}`;
    const storedKey = yield* repository.getThreadNotificationKey(child.id);
    if (Option.getOrNull(storedKey) === key) return null;
    return {
      sourceThreadId: child.id,
      threadId: topLevel.id,
      key,
      outcome,
      threadTitle: topLevel.title,
    } satisfies WebPushNotification;
  });

  let enqueueThread: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;

  const evaluateThread = Effect.fn("WebPush.evaluateThread", { attributes: routineSpan })(
    function* (threadId: ThreadId) {
      const thread = yield* readAwarenessThread(threadId);
      if (thread === null || thread.archivedAt !== null) {
        pendingCompletions.delete(threadId);
        return;
      }
      if (!isListedThreadLineage(thread.lineage)) {
        const notification = yield* subagentNotification(thread);
        if (notification !== null) yield* notify(notification);
        return;
      }
      const project = yield* projects.getById(thread.projectId);
      if (Option.isNone(project)) {
        pendingCompletions.delete(threadId);
        return;
      }
      const pending = pendingCompletions.get(threadId) ?? null;
      const nowMs = yield* Clock.currentTimeMillis;
      const decision = resolveWebPushNotification({
        environmentId: yield* serverEnvironment.getEnvironmentId,
        thread,
        project: project.value,
        alertsSinceMs,
        nowMs,
        storedKey: Option.getOrNull(yield* repository.getThreadNotificationKey(threadId)),
        pendingCompletion: pending,
      });
      switch (decision._tag) {
        case "skip":
          if (decision.clearPending) pendingCompletions.delete(threadId);
          return;
        case "hold": {
          pendingCompletions.set(threadId, { key: decision.key, dueAtMs: decision.dueAtMs });
          // A timer still waiting for this deadline covers the re-check. One that already fired
          // early, or before the wall clock stepped back, needs another.
          if (armedHoldTimers.get(threadId) === decision.dueAtMs) return;
          const { dueAtMs } = decision;
          armedHoldTimers.set(threadId, dueAtMs);
          yield* Effect.sleep(Duration.millis(Math.max(1, dueAtMs - nowMs))).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (armedHoldTimers.get(threadId) === dueAtMs) armedHoldTimers.delete(threadId);
                return enqueueThread(threadId);
              }),
            ),
            Effect.forkIn(scope),
          );
          return;
        }
        case "notify":
          pendingCompletions.delete(threadId);
          yield* notify({
            sourceThreadId: decision.threadId,
            threadId: decision.threadId,
            key: decision.key,
            outcome: decision.outcome,
            threadTitle: decision.threadTitle,
          });
      }
    },
  );

  const worker = yield* makeAgentAwarenessPublishWorker((threadId: ThreadId) =>
    evaluateThread(threadId).pipe(
      // One thread's failure must not stop notifications for the others.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Web Push thread check failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    ),
  );
  enqueueThread = worker.enqueue;

  const removeSessionSubscriptions = (sessionId: AuthSessionId) =>
    repository.removeBySessionIds([sessionId]).pipe(
      Effect.flatMap((removed) => (removed > 0 ? refreshSubscriptionCount : Effect.void)),
      Effect.catch((error) =>
        Effect.logWarning("Failed to remove a signed-out session's Web Push subscriptions", {
          error: error.message,
        }),
      ),
    );

  const sweepUndeliverable = Effect.fn("WebPush.sweepUndeliverable")(function* () {
    let removed = 0;
    for (const subscription of yield* repository.listAll()) {
      if (yield* isDeliverable(subscription)) continue;
      if (yield* repository.removeIfUnchanged(subscription)) removed += 1;
    }
    if (removed > 0) {
      yield* Effect.logInfo("Removed undeliverable Web Push subscriptions", { removed });
    }
  });

  const register = Effect.fn("WebPush.register")(function* (
    sessionId: AuthSessionId,
    input: WebPushRegisterInput,
  ) {
    if (!isAllowedPushEndpoint(input.endpoint)) {
      return yield* new WebPushError({
        reason: "invalid-endpoint",
        message: "This browser's push service is not supported.",
      });
    }
    if (Result.isFailure(parseSubscriptionKeys(input.keys))) {
      return yield* new WebPushError({
        reason: "invalid-keys",
        message: "The push subscription keys are not valid.",
      });
    }
    const appOrigin = input.appOrigin === undefined ? null : normalizeAppOrigin(input.appOrigin);
    if (input.appOrigin !== undefined && appOrigin === null) {
      return yield* new WebPushError({
        reason: "invalid-origin",
        message: "The app origin must be an HTTPS origin.",
      });
    }
    yield* repository
      .upsert({
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        authSessionId: sessionId,
        vapidPublicKey: vapidKeys.publicKey,
        appOrigin,
        titles: input.titles ?? null,
        at: yield* DateTime.now,
      })
      .pipe(Effect.catch(storageError("Could not save the push subscription.")));
    yield* refreshSubscriptionCount;
  });

  // The endpoint alone must not let one session act on another's device. A row another session
  // holds reads as missing; the device's own unsubscribe still ends it, through a 404 or 410.
  const getOwnSubscription = (sessionId: AuthSessionId, endpoint: string) =>
    repository
      .getByEndpoint(endpoint)
      .pipe(
        Effect.map(Option.filter((subscription) => subscription.authSessionId === sessionId)),
        Effect.catch(storageError("Could not read the push subscription.")),
      );

  const unregister = Effect.fn("WebPush.unregister")(function* (
    sessionId: AuthSessionId,
    input: WebPushUnregisterInput,
  ) {
    // One conditional delete, so a session that took the endpoint over meanwhile keeps it.
    const removed = yield* repository
      .removeOwned({ endpoint: input.endpoint, authSessionId: sessionId })
      .pipe(Effect.catch(storageError("Could not remove the push subscription.")));
    if (removed) yield* refreshSubscriptionCount;
  });

  const sendTest = Effect.fn("WebPush.sendTest")(function* (
    sessionId: AuthSessionId,
    input: WebPushSendTestInput,
  ) {
    const subscription = yield* getOwnSubscription(sessionId, input.endpoint);
    if (Option.isNone(subscription)) {
      return yield* new WebPushError({
        reason: "not-registered",
        message: "This device is not registered for push notifications.",
      });
    }
    const { appOrigin, endpoint } = subscription.value;
    const outcome = yield* sender.send({
      subscription: subscription.value,
      payload: {
        ...(appOrigin ? { web_push: 8030 } : {}),
        notification: {
          title: input.title,
          body: input.body,
          tag: TEST_NOTIFICATION_TAG,
          ...(appOrigin ? { navigate: `${appOrigin}/` } : {}),
        },
        t3: { outcome: "test", path: "/" },
      },
    });
    const at = yield* DateTime.now;
    yield* (
      outcome._tag === "delivered"
        ? repository.markSuccess({ endpoint, at })
        : outcome._tag === "gone"
          ? removeSubscription(subscription.value)
          : repository.markFailure({ endpoint, at })
    ).pipe(
      // The push already went out; its bookkeeping failing must not hide the result.
      Effect.catch((error) =>
        Effect.logWarning("Failed to record a Web Push test result", { error: error.message }),
      ),
    );
    return toSendTestResult(outcome);
  });

  const start: WebPush["Service"]["start"] = Effect.fn("WebPush.start")(function* () {
    // A session that ends while the sweep runs is caught by the check before each send.
    yield* forkParked(
      sweepUndeliverable().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to sweep Web Push subscriptions", { error: error.message }),
        ),
        Effect.andThen(refreshSubscriptionCount),
        Effect.andThen(
          Stream.runForEach(sessions.streamChanges, (change) =>
            change.type === "clientRemoved"
              ? removeSessionSubscriptions(change.sessionId)
              : Effect.void,
          ),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        subscriptionCount === 0 || !shouldPublishAgentAwarenessEvent(event)
          ? Effect.void
          : worker.enqueue(event.threadId),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Web Push event stream failed", { cause: Cause.pretty(cause) }),
        ),
      ),
    );
  });

  return WebPush.of({
    getConfig: Effect.succeed({ vapidPublicKey: vapidKeys.publicKey }),
    register,
    unregister,
    sendTest,
    start,
    drain: Effect.andThen(worker.drain, FiberSet.awaitEmpty(deliveries)),
  });
});

const refuseUnavailable = Effect.fn("WebPush.unavailable")(function* () {
  return yield* new WebPushError({
    reason: "unavailable",
    message: "Web Push is unavailable on this server.",
  });
});

const unavailableService = WebPush.of({
  getConfig: Effect.suspend(refuseUnavailable),
  register: refuseUnavailable,
  unregister: refuseUnavailable,
  sendTest: refuseUnavailable,
  start: Effect.fn("WebPush.start")(() => Effect.void),
  drain: Effect.void,
});

// Runs on the same memoized key load the environment descriptor advertises Web Push from, so a
// client never sees the capability while every RPC answers unavailable.
export const layer = Layer.unwrap(
  Effect.map(
    WebPushVapidKeys.WebPushVapidKeysResult,
    Option.match({
      onNone: () => Layer.succeed(WebPush, unavailableService),
      onSome: (keys) =>
        Layer.effect(WebPush, make).pipe(
          Layer.provide(WebPushSender.layer),
          Layer.provide(
            Layer.merge(
              Layer.succeed(WebPushVapidKeys.WebPushVapidKeys, keys),
              WebPushSubscriptions.layer,
            ),
          ),
        ),
    }),
  ),
).pipe(Layer.provide(WebPushVapidKeys.layerResult));
