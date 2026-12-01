import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import type { WebPushOutcome } from "@t3tools/contracts";

import type { SidebarThreadStatus } from "./Sidebar.logic";

export type ThreadNotificationKind = "input" | "completion";

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, if it did. */
  readonly completedAt: number | null;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

/** Matches the push relay's completion confirmation: a final wake can start right after a progress wake. */
export const RELEASED_COMPLETION_GRACE_MS = 5_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

/**
 * Whether the primary server's Web Push sends this alert: completions, failures, and the requests
 * a thread asks itself. Guest requests, usage limits (pushed as failures) and a task's request,
 * which can come from a linked machine, keep the system alert; a pushed one has the same tag.
 */
export function isAlertPushed(
  kind: ThreadNotificationKind,
  status: SidebarThreadStatus,
  thread: { readonly hasPendingApprovals: boolean; readonly hasPendingUserInput: boolean },
): boolean {
  if (kind === "completion") return true;
  switch (status) {
    case "failed":
      return true;
    case "approval":
      return thread.hasPendingApprovals;
    case "input":
      return thread.hasPendingUserInput;
    default:
      return false;
  }
}

/** The outcome a push for this alert carries, or null when push never sends one like it. */
export function pushedAlertOutcome(
  kind: ThreadNotificationKind,
  status: SidebarThreadStatus,
): WebPushOutcome | null {
  if (kind === "completion") return "completed";
  switch (status) {
    case "failed":
    case "limited":
      return "failed";
    case "approval":
      return "approval";
    case "input":
      return "input";
    default:
      return null;
  }
}

/** The page's own alert for a pushed outcome. */
export const PAGE_ALERT_FOR_OUTCOME = {
  completed: { kind: "completion", status: "ready" },
  failed: { kind: "input", status: "failed" },
  approval: { kind: "input", status: "approval" },
  input: { kind: "input", status: "input" },
} as const satisfies Record<
  WebPushOutcome,
  { readonly kind: ThreadNotificationKind; readonly status: SidebarThreadStatus }
>;

/**
 * The push worker hands a pushed alert to a focused window instead of showing it, before or after
 * the page saw the same change. Remembers each thread's latest alert so neither shows it twice.
 */
export function createPushHandoffLedger<Key>() {
  // `pushedFirst`: the worker handed it over before the page saw the thread change.
  const latest = new Map<
    Key,
    { readonly outcome: WebPushOutcome; readonly pushedFirst: boolean }
  >();
  return {
    /**
     * The page's own alert. `show` presents it and says whether the page dealt with it, rather
     * than leaving it to push; a null outcome is never pushed.
     */
    page(key: Key, outcome: WebPushOutcome | null, show: () => boolean): void {
      if (outcome === null) {
        show();
        return;
      }
      const entry = latest.get(key);
      if (entry?.pushedFirst && entry.outcome === outcome) {
        latest.set(key, { outcome, pushedFirst: false });
        return;
      }
      // An alert left to push must show when the worker hands it over.
      if (show()) latest.set(key, { outcome, pushedFirst: false });
      else latest.delete(key);
    },
    /** An alert the worker handed over, unless the page already dealt with the same one. */
    pushed(key: Key, outcome: WebPushOutcome, show: () => void): void {
      if (latest.get(key)?.outcome === outcome) return;
      latest.set(key, { outcome, pushedFirst: true });
      show();
    },
    /** The page saw the thread change, so a handed-over alert is no longer ahead of it. */
    caughtUp(key: Key): void {
      const entry = latest.get(key);
      if (entry?.pushedFirst) latest.set(key, { outcome: entry.outcome, pushedFirst: false });
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of latest.keys()) if (!keys.has(key)) latest.delete(key);
    },
    clear(): void {
      latest.clear();
    },
  };
}

export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind) => void,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Wake completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<
    Key,
    { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const release = (key: Key, at: number) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion");
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attended.delete(key);
      return false;
    }
    if (next.requestId === null) return next.attention !== prior?.attention;
    const seen = attended.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attended.set(key, new Set([next.attention]));
    return true;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // The grace survives updates that keep the wake's completion; anything else cancels it.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const fresh = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (fresh) {
        notify(key, "input");
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      if (next.backgroundWake) {
        release(key, at);
        return;
      }
      handled.set(key, at);
      notify(key, "completion");
    },
    /** A wake completion is waiting out its grace, so the page has not dealt with it yet. */
    holds(key: Key): boolean {
      return releases.has(key);
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, { at, timer }] of releases) {
        clearTimeout(timer);
        releases.set(key, { at, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
    },
  };
}
