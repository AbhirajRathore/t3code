// @effect-diagnostics-next-line nodeBuiltinImport:off -- The receiver side of RFC 8291 needs raw ECDH, HKDF, and AES-GCM.
import * as NodeCrypto from "node:crypto";
import { describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import { encodeBase64Url, WEB_PUSH_MAX_PLAINTEXT_BYTES } from "./webPushCrypto.ts";
import * as WebPushSender from "./WebPushSender.ts";
import { WebPushVapidKeys } from "./WebPushVapidKeys.ts";

const CAPABILITY = "QGuQyavXutnMH-endpoint-capability";
const ENDPOINT = `https://web.push.apple.com/${CAPABILITY}`;
const AUTHORIZATION = "vapid t=header.claims.signature, k=BVapidPublicKey";
const PAYLOAD = {
  notification: { title: "Thread completed", body: "Fix the flaky test", tag: "a2b39fc269b3cc54" },
  t3: { outcome: "completed", path: "/local/thread-1" },
};

const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: string, length: number) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, Buffer.from(info, "latin1"), length));

const makeUserAgent = () => {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = NodeCrypto.randomBytes(16);
  return {
    ecdh,
    auth,
    keys: { p256dh: encodeBase64Url(ecdh.getPublicKey()), auth: encodeBase64Url(auth) },
  };
};

/** What the browser does with the body (RFC 8291 §3.4), independent of the sender's code. */
function decryptAsUserAgent(body: Uint8Array, userAgent: ReturnType<typeof makeUserAgent>) {
  const bytes = Buffer.from(body);
  const salt = bytes.subarray(0, 16);
  const keyIdLength = bytes.readUInt8(20);
  const senderPublicKey = bytes.subarray(21, 21 + keyIdLength);
  const record = bytes.subarray(21 + keyIdLength);
  const keyInfo = `WebPush: info\0${Buffer.concat([userAgent.ecdh.getPublicKey(), senderPublicKey]).toString("latin1")}`;
  const ikm = hkdf(userAgent.ecdh.computeSecret(senderPublicKey), userAgent.auth, keyInfo, 32);
  const decipher = NodeCrypto.createDecipheriv(
    "aes-128-gcm",
    hkdf(ikm, salt, "Content-Encoding: aes128gcm\0", 16),
    hkdf(ikm, salt, "Content-Encoding: nonce\0", 12),
  );
  decipher.setAuthTag(record.subarray(-16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  return {
    recordSize: bytes.readUInt32BE(16),
    plaintext: padded.subarray(0, padded.lastIndexOf(0x02)).toString("utf8"),
  };
}

const makeHarness = (respond: typeof fetch = async () => new Response(null, { status: 201 })) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(respond);
    const authorizationFor = vi.fn((_endpoint: string) => Effect.succeed(AUTHORIZATION));
    const sender = yield* WebPushSender.WebPushSender.pipe(
      Effect.provide(
        WebPushSender.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(WebPushVapidKeys)(
              WebPushVapidKeys.of({
                publicKey: "BVapidPublicKey",
                subject: "mailto:t3code-web-push@example.com",
                authorizationFor,
              }),
            ),
          ),
        ),
      ),
    );
    const userAgent = makeUserAgent();
    const send = (input: Partial<WebPushSender.WebPushSendInput> = {}) =>
      sender
        .send({
          subscription: { endpoint: ENDPOINT, ...userAgent.keys },
          payload: PAYLOAD,
          ...input,
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    return { send, upstream, authorizationFor, userAgent };
  });

const sentRequest = (upstream: ReturnType<typeof vi.fn<typeof fetch>>, index = 0) =>
  Effect.promise(async () => {
    const [url, init] = upstream.mock.calls[index]!;
    return {
      url: String(url),
      init,
      headers: new Headers(init?.headers),
      body: new Uint8Array(await new Response(init?.body).arrayBuffer()),
    };
  });

const captureLogs = () => {
  const lines: Array<string> = [];
  const logger = Logger.make((entry) => lines.push(Logger.formatLogFmt.log(entry)));
  return { lines, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("WebPushSender.send", () => {
  it.effect(
    "posts the encrypted payload with Web Push headers, no redirects and no trace headers",
    () =>
      Effect.gen(function* () {
        const { send, upstream, authorizationFor, userAgent } = yield* makeHarness();

        expect(yield* send()).toEqual({ _tag: "delivered", status: 201 });

        const request = yield* sentRequest(upstream);
        expect(request.url).toBe(ENDPOINT);
        expect(request.init?.method).toBe("POST");
        expect(request.init?.redirect).toBe("error");
        expect(Object.fromEntries(request.headers)).toEqual({
          ttl: "86400",
          urgency: "high",
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          authorization: AUTHORIZATION,
        });
        expect(authorizationFor).toHaveBeenCalledWith(ENDPOINT);
        const received = decryptAsUserAgent(request.body, userAgent);
        expect(received.recordSize).toBe(4096);
        expect(JSON.parse(received.plaintext)).toEqual(PAYLOAD);
      }),
  );

  it.effect("sends the requested ttl, urgency and topic", () =>
    Effect.gen(function* () {
      const { send, upstream } = yield* makeHarness();
      yield* send({ ttlSeconds: 60, urgency: "normal", topic: "a2b39fc269b3cc54" });
      const { headers } = yield* sentRequest(upstream);
      expect(headers.get("ttl")).toBe("60");
      expect(headers.get("urgency")).toBe("normal");
      expect(headers.get("topic")).toBe("a2b39fc269b3cc54");
    }),
  );

  const statusCases: ReadonlyArray<{
    readonly name: string;
    readonly response: () => Response;
    readonly outcome: WebPushSender.WebPushSendOutcome;
  }> = [
    {
      name: "200 is delivered",
      response: () => new Response(null, { status: 200 }),
      outcome: { _tag: "delivered", status: 200 },
    },
    {
      name: "404 is gone",
      response: () => new Response(null, { status: 404 }),
      outcome: { _tag: "gone", status: 404 },
    },
    {
      name: "410 is gone",
      response: () => Response.json({ reason: "Unregistered" }, { status: 410 }),
      outcome: { _tag: "gone", status: 410 },
    },
    {
      name: "400 is rejected with Apple's reason",
      response: () => Response.json({ reason: "BadWebPushTopic" }, { status: 400 }),
      outcome: { _tag: "rejected", status: 400, reason: "BadWebPushTopic" },
    },
    {
      name: "403 keeps only a short token of the reason",
      response: () =>
        Response.json({ reason: `BadJwtToken <b>${"x".repeat(100)}` }, { status: 403 }),
      outcome: {
        _tag: "rejected",
        status: 403,
        reason: `BadJwtTokenb${"x".repeat(52)}`,
      },
    },
    {
      name: "413 without JSON is rejected without a reason",
      response: () => new Response("Payload Too Large", { status: 413 }),
      outcome: { _tag: "rejected", status: 413, reason: null },
    },
    {
      name: "429 is retryable after Retry-After seconds",
      response: () => new Response(null, { status: 429, headers: { "retry-after": "30" } }),
      outcome: { _tag: "retryable", status: 429, retryAfterMs: 30_000 },
    },
    {
      name: "500 is retryable",
      response: () => new Response(null, { status: 500 }),
      outcome: { _tag: "retryable", status: 500, retryAfterMs: null },
    },
    {
      name: "503 is retryable until a Retry-After date",
      response: () =>
        new Response(null, {
          status: 503,
          headers: { "retry-after": "Mon, 30 Nov 2026 12:02:00 GMT" },
        }),
      outcome: { _tag: "retryable", status: 503, retryAfterMs: 120_000 },
    },
  ];

  it.effect.each(statusCases)("$name", ({ response, outcome }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-30T12:00:00Z")));
      const { send } = yield* makeHarness(async () => response());
      expect(yield* send()).toEqual(outcome);
    }),
  );

  it.effect("treats a network error as retryable", () =>
    Effect.gen(function* () {
      const { send } = yield* makeHarness(async () => {
        throw new TypeError("fetch failed");
      });
      expect(yield* send()).toEqual({ _tag: "retryable", status: null, retryAfterMs: null });
    }),
  );

  it.effect("gives up after 10 seconds and aborts the request", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<AbortSignal>();
      const { send } = yield* makeHarness(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            started.resolve(init!.signal!);
            init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
          }),
      );
      const job = yield* send().pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      yield* TestClock.adjust("9999 millis");
      expect(signal.aborted).toBe(false);
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(job)).toEqual({
        _tag: "retryable",
        status: null,
        retryAfterMs: null,
      });
      expect(signal.aborted).toBe(true);
    }),
  );

  it.effect("never requests an endpoint outside the push service allowlist", () =>
    Effect.gen(function* () {
      const { send, upstream, authorizationFor, userAgent } = yield* makeHarness();
      for (const endpoint of [
        `http://web.push.apple.com/${CAPABILITY}`,
        `https://push.example.com/${CAPABILITY}`,
        `https://web.push.apple.com.example.com/${CAPABILITY}`,
        `https://user:pass@web.push.apple.com/${CAPABILITY}`,
        `https://web.push.apple.com:8443/${CAPABILITY}`,
        "https://127.0.0.1/push",
        "not a url",
      ]) {
        expect(yield* send({ subscription: { endpoint, ...userAgent.keys } })).toEqual({
          _tag: "rejected",
          status: null,
          reason: "endpoint-not-allowed",
        });
      }
      expect(upstream).not.toHaveBeenCalled();
      expect(authorizationFor).not.toHaveBeenCalled();
    }),
  );

  it.effect("refuses unusable keys, payloads and topics without sending", () =>
    Effect.gen(function* () {
      const { send, upstream, userAgent } = yield* makeHarness();
      const rejected = (reason: string) => ({ _tag: "rejected", status: null, reason });

      expect(
        yield* send({
          subscription: { endpoint: ENDPOINT, p256dh: "BAAA", auth: userAgent.keys.auth },
        }),
      ).toEqual(rejected("invalid-keys"));
      expect(
        yield* send({ subscription: { endpoint: ENDPOINT, ...userAgent.keys, auth: "AAAA" } }),
      ).toEqual(rejected("invalid-keys"));
      expect(yield* send({ payload: undefined })).toEqual(rejected("invalid-payload"));
      expect(yield* send({ payload: { size: 1n } })).toEqual(rejected("invalid-payload"));
      expect(yield* send({ payload: "x".repeat(WEB_PUSH_MAX_PLAINTEXT_BYTES) })).toEqual(
        rejected("payload-too-large"),
      );
      expect(yield* send({ topic: "thread/1" })).toEqual(rejected("invalid-topic"));
      expect(yield* send({ topic: "x".repeat(33) })).toEqual(rejected("invalid-topic"));
      expect(upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect("logs the push service host, never the endpoint", () =>
    Effect.gen(function* () {
      const logs = captureLogs();
      const { send } = yield* makeHarness(async () => {
        throw new TypeError(`fetch failed for ${ENDPOINT}`);
      });
      yield* Effect.gen(function* () {
        yield* send();
        yield* send({
          subscription: {
            endpoint: `https://push.example.com/${CAPABILITY}`,
            p256dh: "",
            auth: "",
          },
        });
      }).pipe(
        Effect.provide(logs.layer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );

      expect(logs.lines).toHaveLength(2);
      expect(logs.lines[0]).toContain("web.push.apple.com");
      expect(logs.lines[1]).toContain("push.example.com");
      for (const line of logs.lines) expect(line).not.toContain(CAPABILITY);
    }),
  );

  it.effect("traces the push service host, never the endpoint", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const { send, upstream } = yield* makeHarness();
      yield* send().pipe(Effect.withTracer(tracer));

      const recorded = spans.flatMap((span) => [
        span.name,
        ...Array.from(span.attributes.values(), String),
      ]);
      expect(recorded).toContain("WebPushSender.send");
      expect(recorded).toContain("web.push.apple.com");
      expect(recorded.filter((value) => value.includes(CAPABILITY))).toEqual([]);
      const { headers } = yield* sentRequest(upstream);
      expect(headers.has("traceparent") || headers.has("b3")).toBe(false);
    }),
  );
});
