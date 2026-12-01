import {
  EnvironmentId,
  ThreadId,
  WebPushOutcome,
  type WebPushNotificationTitles,
  type WebPushRegisterInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type WebPushSupport =
  | "supported"
  | "needs-https"
  | "needs-home-screen"
  | "ios-too-old"
  | "unsupported";

export interface WebPushEnvironment {
  readonly isElectron: boolean;
  readonly isHostedStaticApp: boolean;
  readonly isSecureContext: boolean;
  readonly hasServiceWorker: boolean;
  readonly hasPushManager: boolean;
  readonly hasNotification: boolean;
  readonly isAppleMobile: boolean;
  readonly isStandalone: boolean;
}

/** The message `push-sw.js` posts to an open window when a notification is tapped. */
const WEB_PUSH_OPEN_PATH_MESSAGE = "t3code:open-path";
/** The message `push-sw.js` posts to a focused window in place of showing a thread alert. */
const WEB_PUSH_ALERT_MESSAGE = "t3code:push-alert";

export function resolveWebPushSupport(environment: WebPushEnvironment): WebPushSupport {
  if (environment.isElectron || environment.isHostedStaticApp) return "unsupported";
  if (!environment.isSecureContext) return "needs-https";
  // iOS and iPadOS deliver Web Push only to web apps opened from the Home Screen.
  if (environment.isAppleMobile && !environment.isStandalone) return "needs-home-screen";
  if (environment.hasServiceWorker && environment.hasPushManager && environment.hasNotification) {
    return "supported";
  }
  return environment.isAppleMobile ? "ios-too-old" : "unsupported";
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/u;

/** Decodes unpadded or padded base64url; null when the text is not base64url. */
export function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> | null {
  const unpadded = value.replace(/=+$/u, "");
  if (!BASE64URL_PATTERN.test(unpadded) || unpadded.length % 4 === 1) return null;
  const base64 = unpadded.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function applicationServerKeyMatches(
  subscriptionKey: ArrayBuffer | null,
  vapidPublicKey: string,
): boolean {
  const expected = base64UrlToUint8Array(vapidPublicKey);
  if (subscriptionKey === null || expected === null) return false;
  const actual = new Uint8Array(subscriptionKey);
  return (
    actual.length === expected.length && actual.every((byte, index) => byte === expected[index])
  );
}

export function subscriptionToRegisterInput(
  subscription: PushSubscriptionJSON,
  appOrigin?: string,
  titles?: WebPushNotificationTitles,
): WebPushRegisterInput | null {
  const endpoint = subscription.endpoint;
  const p256dh = subscription.keys?.p256dh;
  const auth = subscription.keys?.auth;
  if (!endpoint || !p256dh || !auth) return null;
  return {
    endpoint,
    keys: { p256dh, auth },
    ...(appOrigin ? { appOrigin } : {}),
    ...(titles ? { titles } : {}),
  };
}

const PATH_BASE_ORIGIN = "https://t3code.invalid";

/**
 * Same-origin paths only: URL parsing drops tabs and newlines and reads `\` as `/`, and removing
 * dot segments can leave `//host`, which names another site, so the result is checked too.
 */
function normalizeAppPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  try {
    const url = new URL(value, PATH_BASE_ORIGIN);
    const path = `${url.pathname}${url.search}${url.hash}`;
    return url.origin === PATH_BASE_ORIGIN && !path.startsWith("//") ? path : null;
  } catch {
    return null;
  }
}

export function parseOpenPathMessage(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  if (!("type" in data) || data.type !== WEB_PUSH_OPEN_PATH_MESSAGE || !("path" in data)) {
    return null;
  }
  return normalizeAppPath(data.path);
}

const isWebPushOutcome = Schema.is(WebPushOutcome);
const isEnvironmentId = Schema.is(EnvironmentId);
const isThreadId = Schema.is(ThreadId);
// The server's thread path: the environment and thread ids, each URI-encoded.
const THREAD_PATH = /^\/([^/?#]+)\/([^/?#]+)$/u;

function decodePathSegment(segment: string | undefined): string | null {
  if (segment === undefined) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** A pushed thread alert the push worker handed to this page to show by its own rules. */
export interface HandedOverAlert {
  readonly outcome: WebPushOutcome;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The thread title the push carried. */
  readonly body: string | null;
}

export function parsePushAlertMessage(data: unknown): HandedOverAlert | null {
  if (typeof data !== "object" || data === null) return null;
  if (!("type" in data) || data.type !== WEB_PUSH_ALERT_MESSAGE) return null;
  const outcome = "outcome" in data ? data.outcome : undefined;
  const path = "path" in data && typeof data.path === "string" ? THREAD_PATH.exec(data.path) : null;
  if (!isWebPushOutcome(outcome) || path === null) return null;
  const environmentId = decodePathSegment(path[1]);
  const threadId = decodePathSegment(path[2]);
  if (!isEnvironmentId(environmentId) || !isThreadId(threadId)) return null;
  const body = "body" in data && typeof data.body === "string" ? data.body : null;
  return { outcome, environmentId, threadId, body };
}
