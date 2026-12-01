import type {
  WebPushNotificationTitles,
  WebPushRegisterInput,
  WebPushUnregisterInput,
} from "@t3tools/contracts";

import { browserClientOs } from "~/connection/clientMetadata";
import { isElectron } from "~/env";
import { isHostedStaticApp } from "~/hostedPairing";

import {
  applicationServerKeyMatches,
  base64UrlToUint8Array,
  resolveWebPushSupport,
  subscriptionToRegisterInput,
  type WebPushEnvironment,
  type WebPushSupport,
} from "./webPush.logic";

const SERVICE_WORKER_URL = "/push-sw.js";
const SERVICE_WORKER_SCOPE = "/";
const SERVICE_WORKER_READY_TIMEOUT_MS = 15_000;
const ENABLED_STORAGE_KEY = "t3code:web-push-enabled";

/** Upserts the subscription on the server; rejects when the server refuses it. */
export type WebPushRegister = (input: WebPushRegisterInput) => Promise<unknown>;
export type WebPushUnregister = (input: WebPushUnregisterInput) => Promise<unknown>;

/** `message` is diagnostic detail from the browser or server; show it under translated copy. */
interface WebPushFailure {
  readonly _tag: "failed";
  readonly message: string;
}

export type WebPushEnableResult =
  | { readonly _tag: "enabled" }
  | { readonly _tag: "denied" }
  | { readonly _tag: "unsupported" }
  | WebPushFailure;

export type WebPushDisableResult = { readonly _tag: "disabled" } | WebPushFailure;

export type WebPushSyncResult =
  | { readonly _tag: "synced" }
  /** Push was never turned on here, so there is nothing to sync. */
  | { readonly _tag: "inactive" }
  | { readonly _tag: "denied" }
  | { readonly _tag: "unsupported" }
  | WebPushFailure;

interface WebPushSubscribeInput {
  readonly vapidPublicKey: string;
  readonly register: WebPushRegister;
  /** Lets the server send notifications that open the app without the service worker. */
  readonly appOrigin?: string;
  /** Translated notification titles; the server uses English ones without them. */
  readonly titles?: WebPushNotificationTitles;
}

export type WebPushEnableInput = WebPushSubscribeInput;
export type WebPushSyncInput = WebPushSubscribeInput;

function failure(error: unknown): WebPushFailure {
  const message = error instanceof Error ? error.message || error.name : String(error);
  return { _tag: "failed", message };
}

function readWebPushEnvironment(): WebPushEnvironment {
  const browserNavigator = typeof navigator === "undefined" ? undefined : navigator;
  return {
    isElectron,
    isHostedStaticApp: isHostedStaticApp(),
    isSecureContext: globalThis.isSecureContext === true,
    hasServiceWorker: browserNavigator !== undefined && "serviceWorker" in browserNavigator,
    hasPushManager: typeof PushManager !== "undefined",
    hasNotification: typeof Notification !== "undefined",
    isAppleMobile:
      browserNavigator !== undefined &&
      browserClientOs({
        userAgent: browserNavigator.userAgent,
        platform: browserNavigator.platform,
        maxTouchPoints: browserNavigator.maxTouchPoints,
      }) === "iOS",
    isStandalone:
      (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) ||
      (browserNavigator !== undefined &&
        "standalone" in browserNavigator &&
        browserNavigator.standalone === true),
  };
}

export function readWebPushSupport(): WebPushSupport {
  return resolveWebPushSupport(readWebPushEnvironment());
}

// Set only after storage refused a write; storage may still read, and would report a stale value.
let sessionEnabledFlag: boolean | null = null;
const activeListeners = new Set<() => void>();

function readEnabledFlag(): boolean {
  if (sessionEnabledFlag !== null) return sessionEnabledFlag;
  try {
    return localStorage.getItem(ENABLED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeEnabledFlag(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(ENABLED_STORAGE_KEY, "1");
    else localStorage.removeItem(ENABLED_STORAGE_KEY);
    sessionEnabledFlag = null;
  } catch {
    sessionEnabledFlag = enabled;
  }
  for (const listener of activeListeners) listener();
}

function hasNotificationPermission(): boolean {
  return typeof Notification !== "undefined" && Notification.permission === "granted";
}

/** True when push is turned on in this browser: the setting's state, kept across launches. */
export function isWebPushActiveOnThisDevice(): boolean {
  return readEnabledFlag() && hasNotificationPermission();
}

// Whether this page registered the subscription with the server. The stored flag alone outlives
// a failed renewal or a subscription the push service ended, when nothing is pushed here.
let registeredThisPage = false;

/** True when the server pushes this page's threads to this browser, so system alerts would repeat them. */
export function isWebPushDeliveringHere(): boolean {
  return registeredThisPage && isWebPushActiveOnThisDevice();
}

/** The server reported this browser's subscription gone, so nothing is pushed here until it renews. */
export function forgetWebPushRegistration(): void {
  registeredThisPage = false;
}

export function subscribeWebPushActive(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs subscription changes one at a time so a launch sync cannot undo a toggle. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function registerServiceWorker(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register(SERVICE_WORKER_URL, {
    scope: SERVICE_WORKER_SCOPE,
    updateViaCache: "none",
  });
}

export async function registerPushServiceWorker(): Promise<void> {
  const environment = readWebPushEnvironment();
  const support = resolveWebPushSupport(environment);
  if (support === "unsupported" || support === "needs-https" || !environment.hasServiceWorker) {
    return;
  }
  try {
    await registerServiceWorker();
  } catch (error) {
    console.warn("Could not register the push service worker.", error);
  }
}

/** Registering again is a no-op for the same script; it recovers a failed startup registration. */
async function activeRegistration(): Promise<ServiceWorkerRegistration> {
  await registerServiceWorker();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("The push service worker did not start.")),
      SERVICE_WORKER_READY_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([navigator.serviceWorker.ready, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function subscribeAndRegister(
  input: WebPushSubscribeInput,
  applicationServerKey: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const registration = await activeRegistration();
  let subscription = await registration.pushManager.getSubscription();
  if (
    subscription === null ||
    !applicationServerKeyMatches(subscription.options.applicationServerKey, input.vapidPublicKey)
  ) {
    // Browsers refuse a new server key while a subscription for another key exists.
    await subscription?.unsubscribe();
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
  }
  const registerInput = subscriptionToRegisterInput(
    subscription.toJSON(),
    input.appOrigin,
    input.titles,
  );
  if (registerInput === null) {
    throw new Error("The browser returned a push subscription without keys.");
  }
  await input.register(registerInput);
}

/** Call from the click handler: Safari only prompts when permission is requested before any await. */
export async function enableWebPush(input: WebPushEnableInput): Promise<WebPushEnableResult> {
  if (readWebPushSupport() !== "supported") return { _tag: "unsupported" };
  const applicationServerKey = base64UrlToUint8Array(input.vapidPublicKey);
  if (applicationServerKey === null) {
    return failure(new Error("The server sent an invalid push key."));
  }
  let permission: NotificationPermission;
  try {
    permission = await Notification.requestPermission();
  } catch (error) {
    return failure(error);
  }
  if (permission !== "granted") return { _tag: "denied" };
  return exclusive(async () => {
    try {
      await subscribeAndRegister(input, applicationServerKey);
    } catch (error) {
      return failure(error);
    }
    registeredThisPage = true;
    writeEnabledFlag(true);
    return { _tag: "enabled" } as const;
  });
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_SCOPE);
  return registration ? registration.pushManager.getSubscription() : null;
}

/** The endpoint this browser is subscribed with, for `webPush.sendTest`. */
export async function readWebPushEndpoint(): Promise<string | null> {
  try {
    return (await currentSubscription())?.endpoint ?? null;
  } catch {
    return null;
  }
}

/** Either step alone stops delivery: the server drops an endpoint the push service reports gone. */
export function disableWebPush(input: {
  readonly unregister: WebPushUnregister;
}): Promise<WebPushDisableResult> {
  return exclusive(async () => {
    registeredThisPage = false;
    writeEnabledFlag(false);
    let subscription: PushSubscription | null;
    try {
      subscription = await currentSubscription();
    } catch (error) {
      return failure(error);
    }
    if (subscription === null) return { _tag: "disabled" } as const;
    const [unsubscribed, unregistered] = await Promise.allSettled([
      subscription.unsubscribe(),
      input.unregister({ endpoint: subscription.endpoint }),
    ]);
    if (unsubscribed.status === "fulfilled" && unsubscribed.value) {
      return { _tag: "disabled" } as const;
    }
    if (unregistered.status === "fulfilled") return { _tag: "disabled" } as const;
    return failure(unregistered.reason);
  });
}

/** Run on every launch: re-registers (or resubscribes, which needs no gesture once granted). */
export async function syncWebPushSubscription(input: WebPushSyncInput): Promise<WebPushSyncResult> {
  const result = await renewWebPushSubscription(input);
  registeredThisPage = result._tag === "synced";
  return result;
}

async function renewWebPushSubscription(input: WebPushSyncInput): Promise<WebPushSyncResult> {
  if (!readEnabledFlag()) return { _tag: "inactive" };
  if (readWebPushSupport() !== "supported") return { _tag: "unsupported" };
  if (!hasNotificationPermission()) return { _tag: "denied" };
  const applicationServerKey = base64UrlToUint8Array(input.vapidPublicKey);
  if (applicationServerKey === null) {
    return failure(new Error("The server sent an invalid push key."));
  }
  return exclusive(async () => {
    if (!readEnabledFlag()) return { _tag: "inactive" } as const;
    try {
      await subscribeAndRegister(input, applicationServerKey);
    } catch (error) {
      return failure(error);
    }
    return { _tag: "synced" } as const;
  });
}
