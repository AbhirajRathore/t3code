import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  encryptWebPushPayload,
  isAllowedPushEndpoint,
  parseSubscriptionKeys,
  WEB_PUSH_MAX_PLAINTEXT_BYTES,
} from "./webPushCrypto.ts";
import { WebPushVapidKeys } from "./WebPushVapidKeys.ts";

const SEND_TIMEOUT = "10 seconds";
const DEFAULT_TTL_SECONDS = 86_400;
const REASON_MAX_CHARS = 64;
// RFC 8030 §5.4: up to 32 characters from the base64url alphabet.
const TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const PushServiceError = Schema.Struct({ reason: Schema.String });

export type WebPushUrgency = "very-low" | "low" | "normal" | "high";

export interface WebPushSendInput {
  /** As stored: the endpoint and the browser's base64url keys. */
  readonly subscription: {
    readonly endpoint: string;
    readonly p256dh: string;
    readonly auth: string;
  };
  /** JSON-encoded, then encrypted; at most `WEB_PUSH_MAX_PLAINTEXT_BYTES` once encoded. */
  readonly payload: unknown;
  readonly ttlSeconds?: number;
  readonly urgency?: WebPushUrgency;
  /** A newer push with the same topic replaces one the push service still holds. */
  readonly topic?: string;
}

export type WebPushSendOutcome =
  | { readonly _tag: "delivered"; readonly status: number }
  | { readonly _tag: "gone"; readonly status: number }
  | {
      readonly _tag: "rejected";
      /** Null when the push was refused before any request was made. */
      readonly status: number | null;
      readonly reason: string | null;
    }
  | {
      readonly _tag: "retryable";
      /** Null for a network error or timeout. */
      readonly status: number | null;
      readonly retryAfterMs: number | null;
    };

export class WebPushSender extends Context.Service<
  WebPushSender,
  {
    readonly send: (input: WebPushSendInput) => Effect.Effect<WebPushSendOutcome>;
  }
>()("t3/push/WebPushSender") {}

// The endpoint's path is a bearer capability, so logs and spans carry the host only.
const hostOf = (endpoint: string) => URL.parse(endpoint)?.hostname || "unparseable";

function encryptPayload(input: WebPushSendInput): Result.Result<Uint8Array, string> {
  const keys = parseSubscriptionKeys(input.subscription);
  if (Result.isFailure(keys)) return Result.fail("invalid-keys");
  let json: string | undefined;
  try {
    json = JSON.stringify(input.payload);
  } catch {
    json = undefined;
  }
  if (json === undefined) return Result.fail("invalid-payload");
  const plaintext = new TextEncoder().encode(json);
  if (plaintext.byteLength > WEB_PUSH_MAX_PLAINTEXT_BYTES) return Result.fail("payload-too-large");
  return Result.succeed(encryptWebPushPayload({ plaintext, ...keys.success }));
}

/** Retry-After as delay-seconds or an HTTP-date (RFC 9110 §10.2.3). */
function parseRetryAfterMs(value: string | undefined, nowMs: number): number | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (/^\d+$/u.test(trimmed)) return Number(trimmed) * 1000;
  return Option.match(DateTime.make(trimmed), {
    onNone: () => null,
    onSome: (at) => Math.max(0, DateTime.toEpochMillis(at) - nowMs),
  });
}

// Apple explains a rejection as JSON `{"reason":"BadJwtToken"}`; keep a short token of it.
const sanitizeReason = (reason: string) =>
  reason.replace(/[^\w.-]/gu, "").slice(0, REASON_MAX_CHARS) || null;

const classifyResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const { status } = response;
  if (status >= 200 && status < 300) return { _tag: "delivered", status } as const;
  if (status === 404 || status === 410) return { _tag: "gone", status } as const;
  if (status === 429 || status >= 500) {
    const nowMs = yield* Clock.currentTimeMillis;
    const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"], nowMs);
    return { _tag: "retryable", status, retryAfterMs } as const;
  }
  const reason = yield* HttpClientResponse.schemaBodyJson(PushServiceError)(response).pipe(
    Effect.map((body) => sanitizeReason(body.reason)),
    Effect.orElseSucceed(() => null),
  );
  return { _tag: "rejected", status, reason } as const;
});

const transportFailure = (host: string, reason: "network" | "timeout") =>
  Effect.logDebug("web push request did not complete", { host, reason }).pipe(
    Effect.as<WebPushSendOutcome>({ _tag: "retryable", status: null, retryAfterMs: null }),
  );

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const vapidKeys = yield* WebPushVapidKeys;

  const send = Effect.fn("WebPushSender.send")(function* (
    input: WebPushSendInput,
  ): Effect.fn.Return<WebPushSendOutcome> {
    const { endpoint } = input.subscription;
    const host = hostOf(endpoint);
    yield* Effect.annotateCurrentSpan("push.host", host);
    // Rows are validated on register, but a request to any other host would be SSRF.
    if (!isAllowedPushEndpoint(endpoint)) {
      yield* Effect.logWarning("web push endpoint refused; not a known push service", { host });
      return { _tag: "rejected", status: null, reason: "endpoint-not-allowed" };
    }
    if (input.topic !== undefined && !TOPIC_PATTERN.test(input.topic)) {
      return { _tag: "rejected", status: null, reason: "invalid-topic" };
    }
    const body = yield* Effect.sync(() => encryptPayload(input));
    if (Result.isFailure(body)) {
      return { _tag: "rejected", status: null, reason: body.failure };
    }

    const authorization = yield* vapidKeys.authorizationFor(endpoint);
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.setHeaders({
        ttl: String(input.ttlSeconds ?? DEFAULT_TTL_SECONDS),
        urgency: input.urgency ?? "high",
        "content-encoding": "aes128gcm",
        authorization,
        ...(input.topic === undefined ? {} : { topic: input.topic }),
      }),
      HttpClientRequest.bodyUint8Array(body.success, "application/octet-stream"),
    );
    return yield* http.execute(request).pipe(
      Effect.flatMap(classifyResponse),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // The client span would record the full endpoint as url.full.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.catchTags({ HttpClientError: () => transportFailure(host, "network") }),
      Effect.timeoutOrElse({
        duration: SEND_TIMEOUT,
        orElse: () => transportFailure(host, "timeout"),
      }),
    );
  });

  return WebPushSender.of({ send });
});

export const layer = Layer.effect(WebPushSender, make);
