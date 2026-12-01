import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const WebPushEndpoint = Schema.String.check(Schema.isMaxLength(2048));
const WebPushNotificationTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

export const WebPushOutcome = Schema.Literals(["completed", "failed", "approval", "input"]);
export type WebPushOutcome = typeof WebPushOutcome.Type;

/** The client's translated notification titles; the server sends English ones without them. */
export const WebPushNotificationTitles = Schema.Struct({
  completed: WebPushNotificationTitle,
  failed: WebPushNotificationTitle,
  approval: WebPushNotificationTitle,
  input: WebPushNotificationTitle,
});
export type WebPushNotificationTitles = typeof WebPushNotificationTitles.Type;

export const WebPushConfig = Schema.Struct({
  /** Base64url of the 65-byte uncompressed P-256 point, the `applicationServerKey` to subscribe with. */
  vapidPublicKey: Schema.String,
});
export type WebPushConfig = typeof WebPushConfig.Type;

/** A browser `PushSubscription`, bound on the server to the session that registers it. */
export const WebPushRegisterInput = Schema.Struct({
  endpoint: WebPushEndpoint,
  keys: Schema.Struct({
    p256dh: Schema.String.check(Schema.isMaxLength(256)),
    auth: Schema.String.check(Schema.isMaxLength(64)),
  }),
  /** The app's origin; a notification opens its thread there without the service worker. */
  appOrigin: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  titles: Schema.optionalKey(WebPushNotificationTitles),
});
export type WebPushRegisterInput = typeof WebPushRegisterInput.Type;

export const WebPushUnregisterInput = Schema.Struct({
  endpoint: WebPushEndpoint,
});
export type WebPushUnregisterInput = typeof WebPushUnregisterInput.Type;

export const WebPushSendTestInput = Schema.Struct({
  endpoint: WebPushEndpoint,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  body: Schema.String.check(Schema.isMaxLength(240)),
});
export type WebPushSendTestInput = typeof WebPushSendTestInput.Type;

export const WebPushSendTestResult = Schema.Struct({
  status: Schema.Literals(["delivered", "gone", "rejected", "unreachable"]),
  httpStatus: Schema.optionalKey(Schema.Number),
});
export type WebPushSendTestResult = typeof WebPushSendTestResult.Type;

export const WebPushErrorReason = Schema.Literals([
  "invalid-endpoint",
  "invalid-keys",
  "invalid-origin",
  "not-registered",
  "storage",
  "unavailable",
]);
export type WebPushErrorReason = typeof WebPushErrorReason.Type;

export class WebPushError extends Schema.TaggedError<WebPushError>()("WebPushError", {
  reason: WebPushErrorReason,
  message: Schema.String,
}) {}
