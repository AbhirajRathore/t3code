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
import { parseOpenPathMessage } from "./webPush.logic";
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

async function syncTarget(
  registry: AtomRegistry.AtomRegistry,
  target: WebPushSyncTarget,
): Promise<void> {
  // The server sends these titles later, so they must be in the UI language, not the English fallback.
  await whenLocaleReady();
  const register = async (input: WebPushRegisterInput) => {
    const result = await runAtomCommand(
      registry,
      webPushEnvironment.register,
      { environmentId: target.environmentId, input },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  };
  const result = await syncWebPushSubscription({
    vapidPublicKey: target.vapidPublicKey,
    register,
    appOrigin: window.location.origin,
    titles: readNotificationTitles(),
  });
  if (result._tag === "failed") {
    console.warn("Could not renew this device's push subscription.", result.message);
  }
}

/**
 * Keeps this page's Web Push working: registers the push worker, opens the thread of a tapped
 * notification, and renews the subscription with the primary server once per server key.
 */
export function startWebPushSync(
  registry: AtomRegistry.AtomRegistry,
  router: Pick<AnyRouter, "navigate">,
): () => void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return () => {};
  const openTappedThread = (event: MessageEvent) => {
    const path = parseOpenPathMessage(event.data);
    if (path !== null) void router.navigate({ href: path });
  };
  navigator.serviceWorker.addEventListener("message", openTappedThread);
  // A tap that launched the app can post before this listener existed; the last one wins.
  const launchPath = takeEarlyServiceWorkerMessages()
    .map(parseOpenPathMessage)
    .findLast((path) => path !== null);
  if (launchPath != null) void router.navigate({ href: launchPath });
  void registerPushServiceWorker();

  // Turning push on registers it, so only a device that already receives push needs renewing.
  const synced = new Set<string>();
  const stopSync = isWebPushActiveOnThisDevice()
    ? registry.subscribe(
        webPushSyncTargetAtom,
        (target) => {
          if (target === null) return;
          const key = `${target.environmentId}\n${target.vapidPublicKey}`;
          if (synced.has(key)) return;
          synced.add(key);
          void syncTarget(registry, target);
        },
        { immediate: true },
      )
    : () => {};

  return () => {
    navigator.serviceWorker.removeEventListener("message", openTappedThread);
    stopSync();
  };
}
