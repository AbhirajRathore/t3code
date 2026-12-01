import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  WebPushNotificationTitles,
  WebPushOutcome,
  WebPushRegisterInput,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { whenLocaleReady } from "../i18n/runtime";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment } from "../state/server";
import { webPushEnvironment } from "../state/webPush";
import { takeEarlyServiceWorkerMessages } from "./earlyServiceWorkerMessages";
import { handOverAlert } from "./pushAlertHandoff";
import { parseOpenPathMessage, parsePushAlertMessage } from "./webPush.logic";
import {
  isWebPushActiveOnThisDevice,
  registerPushServiceWorker,
  syncWebPushSubscription,
} from "./webPushClient";

// Same English as the in-app alerts, so both read the same in every language.
const NOTIFICATION_TITLES = {
  completed: msg("Thread completed"),
  failed: msg("Thread failed"),
  approval: msg("Approval needed"),
  input: msg("Input needed"),
} satisfies Record<WebPushOutcome, string>;

interface WebPushSyncTarget {
  readonly environmentId: EnvironmentId;
  readonly vapidPublicKey: string;
}

/** The primary server's push key, once that server sends Web Push and this session may register. */
const webPushSyncTargetAtom = Atom.make((get): WebPushSyncTarget | null => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const serverConfig = get(serverEnvironment.configValueAtom(environmentId));
  if (serverConfig?.environment.capabilities.webPush !== true) return null;
  if (!get(webPushEnvironment.register.permissionAtom(environmentId))) return null;
  const config = AsyncResult.getOrElse(
    get(webPushEnvironment.config({ environmentId, input: {} })),
    () => null,
  );
  return config === null ? null : { environmentId, vapidPublicKey: config.vapidPublicKey };
}).pipe(Atom.withLabel("web-push-sync-target"));

function readNotificationTitles(): WebPushNotificationTitles {
  return {
    completed: m(NOTIFICATION_TITLES.completed),
    failed: m(NOTIFICATION_TITLES.failed),
    approval: m(NOTIFICATION_TITLES.approval),
    input: m(NOTIFICATION_TITLES.input),
  };
}

// Spread over a few minutes so a cold launch on a flaky connection outlasts the reconnect.
const RENEWAL_RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 120_000];

function targetKey(target: WebPushSyncTarget): string {
  return `${target.environmentId}\n${target.vapidPublicKey}`;
}

/** Resolves false when the renewal failed and is worth trying again. */
async function syncTarget(
  registry: AtomRegistry.AtomRegistry,
  target: WebPushSyncTarget,
): Promise<boolean> {
  // The server sends these titles later, so they should be in the UI language. A locale that fails
  // to load leaves the UI in English too, so register with English titles rather than not at all.
  try {
    await whenLocaleReady();
  } catch (error) {
    console.warn("Could not load the UI language for push notification titles.", error);
  }
  const register = async (input: WebPushRegisterInput) => {
    const result = await runAtomCommand(
      registry,
      webPushEnvironment.register,
      { environmentId: target.environmentId, input },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  };
  try {
    const result = await syncWebPushSubscription({
      vapidPublicKey: target.vapidPublicKey,
      register,
      appOrigin: window.location.origin,
      titles: readNotificationTitles(),
    });
    if (result._tag !== "failed") return true;
    console.warn("Could not renew this device's push subscription.", result.message);
  } catch (error) {
    console.warn("Could not renew this device's push subscription.", error);
  }
  return false;
}

/**
 * Renews the subscription for the latest target, one renewal at a time. A failure retries a few
 * times while that target stays current; after that, the target emitting again (as on a server
 * reconnect) starts another round.
 */
function keepSubscriptionRenewed(registry: AtomRegistry.AtomRegistry): () => void {
  const synced = new Set<string>();
  let target: WebPushSyncTarget | null = null;
  let running = false;
  // The current target emitted again, as on a server reconnect, during this attempt or its wait.
  let reemitted = false;
  let stopped = false;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  // syncTarget never rejects, so `running` always clears.
  const run = async (): Promise<void> => {
    const current = target;
    if (stopped || current === null) return;
    const key = targetKey(current);
    if (synced.has(key)) return;
    running = true;
    const renewed = await syncTarget(registry, current);
    running = false;
    if (renewed) {
      synced.add(key);
    } else if (target !== null && targetKey(target) === key) {
      // A reconnect during the last attempt or its wait starts another round, as one after it would.
      if (reemitted && retries >= RENEWAL_RETRY_DELAYS_MS.length) retries = 0;
      const delay = RENEWAL_RETRY_DELAYS_MS[retries];
      if (delay === undefined || stopped) return;
      retries += 1;
      reemitted = false;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void run();
      }, delay);
      return;
    }
    // The target may have changed during the renewal; renew the newest one now.
    await run();
  };

  const follow = (next: WebPushSyncTarget | null) => {
    if ((next && targetKey(next)) !== (target && targetKey(target))) {
      // The old target's retry must not hold back the new one, which gets its own retries.
      cancelRetry();
      retries = 0;
    }
    target = next;
    // A running renewal moves on to the new target when it ends; a pending retry keeps its turn.
    if (running || retryTimer !== undefined) {
      reemitted = true;
      return;
    }
    retries = 0;
    reemitted = false;
    void run();
  };

  const unsubscribe = registry.subscribe(webPushSyncTargetAtom, follow, { immediate: true });
  return () => {
    stopped = true;
    cancelRetry();
    unsubscribe();
  };
}

function receivePushAlert(data: unknown): void {
  const alert = parsePushAlertMessage(data);
  if (alert !== null) handOverAlert(alert);
}

/**
 * Keeps this page's Web Push working: registers the push worker, opens the thread of a tapped
 * notification, passes on alerts the worker left to this focused page, and renews the
 * subscription with the primary server once per server key, retrying a renewal that failed.
 */
export function startWebPushSync(
  registry: AtomRegistry.AtomRegistry,
  router: Pick<AnyRouter, "navigate">,
): () => void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return () => {};
  const onWorkerMessage = (event: MessageEvent) => {
    const path = parseOpenPathMessage(event.data);
    if (path !== null) void router.navigate({ href: path });
    else receivePushAlert(event.data);
  };
  navigator.serviceWorker.addEventListener("message", onWorkerMessage);
  // A tap that launched the app can post before this listener existed; the last one wins. The
  // thread notifications start first, so they hear alerts posted while the app loaded.
  const earlyMessages = takeEarlyServiceWorkerMessages();
  for (const data of earlyMessages) receivePushAlert(data);
  const launchPath = earlyMessages.map(parseOpenPathMessage).findLast((path) => path !== null);
  if (launchPath != null) void router.navigate({ href: launchPath });
  void registerPushServiceWorker();

  // Turning push on registers it, so only a device that already receives push needs renewing.
  const stopSync = isWebPushActiveOnThisDevice() ? keepSubscriptionRenewed(registry) : () => {};

  return () => {
    navigator.serviceWorker.removeEventListener("message", onWorkerMessage);
    stopSync();
  };
}
