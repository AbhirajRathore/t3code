import type {
  EnvironmentId,
  Project,
  ThreadId,
  WebPushNotificationTitles,
  WebPushOutcome,
} from "@t3tools/contracts";
import { type AgentAwarenessPhase, projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { threadNotificationTag } from "@t3tools/shared/threadNotificationTag";
import * as DateTime from "effect/DateTime";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";

// A run that ends right before its continuation starts must not alert.
const COMPLETION_HOLD_MS = 5_000;
const BODY_MAX_CHARS = 200;

const DEFAULT_TITLES: WebPushNotificationTitles = {
  completed: "Thread completed",
  failed: "Thread failed",
  approval: "Approval needed",
  input: "Input needed",
};

export interface WebPushPendingCompletion {
  readonly key: string;
  readonly dueAtMs: number;
}

export interface ResolveWebPushNotificationInput {
  readonly environmentId: EnvironmentId;
  readonly thread: AgentAwarenessThread;
  readonly project: Pick<Project, "title">;
  /**
   * Completions and failures at or before this time never alert: when the server started, or
   * when a device subscribed after none were, since outcomes from then were never judged.
   */
  readonly alertsSinceMs: number;
  readonly nowMs: number;
  /** The last key this thread notified for, persisted so a restart does not repeat it. */
  readonly storedKey: string | null;
  readonly pendingCompletion: WebPushPendingCompletion | null;
}

/** A notify replaces any held completion; a skip says whether one must be dropped. */
export type WebPushNotificationDecision =
  | { readonly _tag: "skip"; readonly clearPending: boolean }
  | { readonly _tag: "hold"; readonly key: string; readonly dueAtMs: number }
  | {
      readonly _tag: "notify";
      readonly key: string;
      readonly outcome: WebPushOutcome;
      readonly threadId: ThreadId;
      readonly threadTitle: string;
    };

function notificationTarget(
  thread: AgentAwarenessThread,
  phase: AgentAwarenessPhase | undefined,
): { readonly key: string; readonly outcome: WebPushOutcome } | null {
  switch (phase) {
    case "completed":
    case "failed":
      return thread.latestRunId === null
        ? null
        : { key: `${phase}:${thread.latestRunId}`, outcome: phase };
    case "waiting_for_approval":
      return thread.pendingRuntimeRequest === null
        ? null
        : { key: `approval:${thread.pendingRuntimeRequest.id}`, outcome: "approval" };
    case "waiting_for_input":
      return thread.pendingRuntimeRequest === null
        ? null
        : { key: `input:${thread.pendingRuntimeRequest.id}`, outcome: "input" };
    default:
      return null;
  }
}

// Judged at completion time, like the relay: a completion confirmed after the snooze ends stays
// silent, and a snooze set after the run ended does not hide it.
function snoozedAtCompletion(thread: AgentAwarenessThread, completedAtMs: number): boolean {
  if (thread.snoozedAt != null && completedAtMs < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAtMs);
}

/**
 * The thread's alert, if it has one. A run's outcome stays alertable when the thread settles
 * during the hold or right after the run ends (a PR merged during the run settles it at once),
 * as the relay does.
 */
function resolveTarget(
  input: ResolveWebPushNotificationInput,
): { readonly key: string; readonly outcome: WebPushOutcome } | null {
  const { thread, pendingCompletion } = input;
  const project = (candidate: AgentAwarenessThread) =>
    notificationTarget(
      candidate,
      projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project: input.project,
        thread: candidate,
      })?.phase,
    );
  const target = project(thread);
  if (target !== null || thread.settledOverride !== "settled") return target;
  // Settling hides only finished runs, so this is a completion, a failure, or nothing.
  const unsettled = project({ ...thread, settledOverride: null });
  if (unsettled === null || pendingCompletion?.key === unsettled.key) return unsettled;
  const completedAtMs =
    thread.latestRunCompletedAt == null
      ? null
      : DateTime.toEpochMillis(thread.latestRunCompletedAt);
  return completedAtMs !== null && input.nowMs - completedAtMs <= COMPLETION_HOLD_MS
    ? unsettled
    : null;
}

/** Decides what one thread snapshot should push: nothing, a held completion, or a notification. */
export function resolveWebPushNotification(
  input: ResolveWebPushNotificationInput,
): WebPushNotificationDecision {
  const { thread, pendingCompletion } = input;
  const skip = { _tag: "skip", clearPending: pendingCompletion !== null } as const;
  const target = resolveTarget(input);
  if (target === null || target.key === input.storedKey) return skip;
  const { key, outcome } = target;

  if (outcome === "completed" || outcome === "failed") {
    if (thread.latestRunCompletedAt == null) return skip;
    const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt);
    if (completedAtMs <= input.alertsSinceMs) return skip;
    if (outcome === "completed" && snoozedAtCompletion(thread, completedAtMs)) return skip;
  }

  if (outcome === "completed") {
    if (pendingCompletion?.key !== key) {
      return { _tag: "hold", key, dueAtMs: input.nowMs + COMPLETION_HOLD_MS };
    }
    if (input.nowMs < pendingCompletion.dueAtMs) {
      return { _tag: "hold", key, dueAtMs: pendingCompletion.dueAtMs };
    }
  }

  return { _tag: "notify", key, outcome, threadId: thread.id, threadTitle: thread.title };
}

/** The web app's route for a thread, and the tag its in-page notifications use. */
export function webPushThreadTarget(
  environmentId: string,
  threadId: string,
): { readonly path: string; readonly tag: string } {
  return {
    path: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
    tag: threadNotificationTag(environmentId, threadId),
  };
}

// Counted in code points so an emoji at the limit is not split into a lone surrogate.
const clampBody = (text: string) => Array.from(text).slice(0, BODY_MAX_CHARS).join("");

/**
 * The push body. `web_push: 8030` is Declarative Web Push (iOS 18.4+), shown even without the
 * service worker; its `navigate` must be absolute, so both need the client's origin.
 */
export function buildWebPushPayload(input: {
  readonly outcome: WebPushOutcome;
  readonly threadTitle: string;
  readonly path: string;
  readonly tag: string;
  readonly titles: WebPushNotificationTitles | null;
  readonly appOrigin: string | null;
}) {
  const { appOrigin, outcome, path } = input;
  return {
    ...(appOrigin ? { web_push: 8030 } : {}),
    notification: {
      title: input.titles?.[outcome] ?? DEFAULT_TITLES[outcome],
      body: clampBody(input.threadTitle),
      tag: input.tag,
      silent: false,
      ...(appOrigin ? { navigate: `${appOrigin}${path}` } : {}),
    },
    t3: { outcome, path },
  };
}
