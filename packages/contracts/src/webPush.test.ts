import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import {
  WebPushError,
  WebPushRegisterInput,
  WebPushSendTestInput,
  WebPushSendTestResult,
} from "./webPush.ts";

const decodeRegister = Schema.decodeUnknownSync(WebPushRegisterInput);
const decodeSendTest = Schema.decodeUnknownSync(WebPushSendTestInput);

const subscription = {
  endpoint: "https://web.push.apple.com/QGuQyavXutnMUv4SITb8a2",
  keys: {
    p256dh:
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  },
};
const titles = {
  completed: "Thread completed",
  failed: "Thread failed",
  approval: "Approval needed",
  input: "Input needed",
};

describe("WebPushRegisterInput", () => {
  it("accepts a subscription without an origin or titles", () => {
    expect(decodeRegister(subscription)).toEqual(subscription);
  });

  it("accepts every field at its limit", () => {
    const input = {
      endpoint: `https://${"a".repeat(2040)}`,
      keys: { p256dh: "A".repeat(256), auth: "A".repeat(64) },
      appOrigin: `https://${"a".repeat(504)}`,
      titles: { ...titles, input: "x".repeat(120) },
    };
    expect(decodeRegister(input)).toEqual(input);
  });

  it("trims the translated titles it carries", () => {
    const input = decodeRegister({
      ...subscription,
      appOrigin: "https://box.tailnet.ts.net",
      titles: { ...titles, completed: "  Fil terminé  " },
    });
    expect(input.appOrigin).toBe("https://box.tailnet.ts.net");
    expect(input.titles).toEqual({ ...titles, completed: "Fil terminé" });
  });

  it.each([
    { name: "a blank title", patch: { titles: { ...titles, failed: "   " } } },
    { name: "a missing title", patch: { titles: { completed: "Done" } } },
    {
      name: "a title over 120 characters",
      patch: { titles: { ...titles, input: "x".repeat(121) } },
    },
    {
      name: "an endpoint over 2048 characters",
      patch: { endpoint: `https://${"a".repeat(2041)}` },
    },
    {
      name: "an oversized p256dh key",
      patch: { keys: { ...subscription.keys, p256dh: "A".repeat(257) } },
    },
    {
      name: "an oversized auth secret",
      patch: { keys: { ...subscription.keys, auth: "A".repeat(65) } },
    },
    { name: "an origin over 512 characters", patch: { appOrigin: `https://${"a".repeat(505)}` } },
    { name: "missing keys", patch: { keys: undefined } },
  ])("rejects $name", ({ patch }) => {
    expect(() => decodeRegister({ ...subscription, ...patch })).toThrow();
  });
});

describe("WebPushSendTestInput", () => {
  it("requires a title and bounds the body", () => {
    const input = { endpoint: subscription.endpoint, title: "Test", body: "Hello" };
    expect(decodeSendTest(input)).toEqual(input);
    expect(() => decodeSendTest({ ...input, title: "" })).toThrow();
    expect(() => decodeSendTest({ ...input, body: "x".repeat(241) })).toThrow();
  });
});

describe("WebPushSendTestResult", () => {
  it("carries the push service's status only when it answered", () => {
    const decode = Schema.decodeUnknownSync(WebPushSendTestResult);
    expect(decode({ status: "delivered", httpStatus: 201 })).toEqual({
      status: "delivered",
      httpStatus: 201,
    });
    expect(decode({ status: "unreachable" })).toEqual({ status: "unreachable" });
    expect(() => decode({ status: "sent" })).toThrow();
  });
});

describe("WebPushError", () => {
  it("round-trips its reason and message", () => {
    const codec = Schema.toCodecJson(WebPushError);
    const error = new WebPushError({ reason: "not-registered", message: "Not registered." });
    const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));
    expect(decoded).toBeInstanceOf(WebPushError);
    expect(decoded).toMatchObject({ reason: "not-registered", message: "Not registered." });
  });
});

describe("webPush RPCs", () => {
  const rpc = (tag: string) => {
    const registered = WsRpcGroup.requests.get(tag);
    if (registered === undefined) throw new Error(`${tag} is not registered`);
    return registered;
  };
  const methods = [
    WS_METHODS.webPushGetConfig,
    WS_METHODS.webPushRegister,
    WS_METHODS.webPushUnregister,
    WS_METHODS.webPushSendTest,
  ];

  it("serves config, registration and test sends over the socket", () => {
    expect(methods).toEqual([
      "webPush.getConfig",
      "webPush.register",
      "webPush.unregister",
      "webPush.sendTest",
    ]);
    const decodeConfig = Schema.decodeUnknownSync(rpc(WS_METHODS.webPushGetConfig).successSchema);
    const decodeRegisterPayload = Schema.decodeUnknownSync(
      rpc(WS_METHODS.webPushRegister).payloadSchema,
    );
    const decodeUnregisterPayload = Schema.decodeUnknownSync(
      rpc(WS_METHODS.webPushUnregister).payloadSchema,
    );
    const decodeSendTestResult = Schema.decodeUnknownSync(
      rpc(WS_METHODS.webPushSendTest).successSchema,
    );
    const config = { vapidPublicKey: subscription.keys.p256dh };
    expect(decodeConfig(config)).toEqual(config);
    expect(() =>
      decodeRegisterPayload({ ...subscription, endpoint: `https://${"a".repeat(2041)}` }),
    ).toThrow();
    expect(decodeUnregisterPayload({ endpoint: subscription.endpoint })).toEqual({
      endpoint: subscription.endpoint,
    });
    expect(decodeSendTestResult({ status: "gone" })).toEqual({ status: "gone" });
  });

  it.each(methods)("%s fails with a push or authorization error", (method) => {
    const decodeError = Schema.decodeUnknownSync(rpc(method).errorSchema);
    expect(decodeError({ _tag: "WebPushError", reason: "storage", message: "No." })).toBeInstanceOf(
      WebPushError,
    );
    expect(
      decodeError({
        _tag: "EnvironmentAuthorizationError",
        message: "No.",
        requiredScope: AuthOrchestrationReadScope,
      }),
    ).toBeInstanceOf(EnvironmentAuthorizationError);
  });

  it("guards the client's push writes with the thread read scope", () => {
    for (const method of [
      WS_METHODS.webPushRegister,
      WS_METHODS.webPushUnregister,
      WS_METHODS.webPushSendTest,
    ]) {
      expect(clientRpcRequiredScopes(method, undefined)).toEqual([AuthOrchestrationReadScope]);
    }
    expect(clientRpcRequiredScopes(WS_METHODS.webPushGetConfig, {})).toEqual([]);
  });
});
