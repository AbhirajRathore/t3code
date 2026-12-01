import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { routineSpan } from "@t3tools/shared/observability";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  createVapidJwt,
  generateVapidKeyPair,
  isValidVapidKeyPair,
  isValidVapidSubject,
  vapidAuthorizationHeader,
  type VapidKeyPair,
} from "./webPushCrypto.ts";

const VAPID_KEY_PAIR_SECRET = "web-push-vapid-p256-key-pair";
const KEY_PAIR_RESOURCE = "Web Push VAPID key pair";
// Deliberately non-identifying: push services only need a syntactically valid contact.
const DEFAULT_SUBJECT = "mailto:t3code-web-push@example.com";
const JWT_LIFETIME_SECONDS = 12 * 60 * 60;
const JWT_RENEW_BEFORE_SECONDS = 60 * 60;

const VapidKeyPairJson = Schema.fromJsonString(
  Schema.Struct({ publicKey: Schema.String, privateKey: Schema.String }),
);
const decodeVapidKeyPair = Schema.decodeUnknownEffect(VapidKeyPairJson);
const encodeVapidKeyPair = Schema.encodeEffect(VapidKeyPairJson);

const optionalTrimmedRedacted = (name: string) =>
  Config.Redacted(name).pipe(
    Config.option,
    Config.map(Option.map((value) => Redacted.make(Redacted.value(value).trim()))),
    Config.map(Option.filter((value) => Redacted.value(value).length > 0)),
  );

const vapidKeyPairOverride = Config.all({
  publicKey: optionalTrimmedRedacted("T3CODE_WEB_PUSH_VAPID_PUBLIC_KEY"),
  privateKey: optionalTrimmedRedacted("T3CODE_WEB_PUSH_VAPID_PRIVATE_KEY"),
});

const subjectOverride = Config.String("T3CODE_WEB_PUSH_SUBJECT").pipe(
  Config.option,
  Config.map(Option.map((value) => value.trim())),
  Config.map(Option.filter((value) => value.length > 0)),
);

export class WebPushVapidKeys extends Context.Service<
  WebPushVapidKeys,
  {
    /** Uncompressed P-256 point, base64url: the browser's `applicationServerKey`. */
    readonly publicKey: string;
    readonly subject: string;
    /** The `Authorization` header value for a push to `endpoint`, cached per push-service origin. */
    readonly authorizationFor: (endpoint: string) => Effect.Effect<string>;
  }
>()("t3/push/WebPushVapidKeys") {}

const readStoredKeyPair = Effect.fn("WebPushVapidKeys.readStoredKeyPair")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const encoded = yield* secrets.get(VAPID_KEY_PAIR_SECRET);
  if (Option.isNone(encoded)) {
    return { _tag: "missing" } as const;
  }
  const decoded = yield* decodeVapidKeyPair(new TextDecoder().decode(encoded.value)).pipe(
    Effect.option,
  );
  return Option.isSome(decoded) && isValidVapidKeyPair(decoded.value)
    ? ({ _tag: "valid", keyPair: decoded.value } as const)
    : ({ _tag: "unusable" } as const);
});

const encodeStoredKeyPair = (keyPair: VapidKeyPair) =>
  encodeVapidKeyPair(keyPair).pipe(
    Effect.map((json) => new TextEncoder().encode(json)),
    Effect.mapError(
      (cause) =>
        new ServerSecretStore.SecretStoreEncodeError({ resource: KEY_PAIR_RESOURCE, cause }),
    ),
  );

const getOrCreateStoredKeyPair = Effect.fn("WebPushVapidKeys.getOrCreateStoredKeyPair")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const stored = yield* readStoredKeyPair(secrets);
  if (stored._tag === "valid") {
    return stored.keyPair;
  }

  const generated = yield* Effect.sync(generateVapidKeyPair);
  const encoded = yield* encodeStoredKeyPair(generated);
  if (stored._tag === "unusable") {
    // An optional feature must not stop the server; subscriptions bound to the old key are swept.
    yield* Effect.logWarning("Replacing an unreadable Web Push VAPID key pair.");
    yield* secrets.set(VAPID_KEY_PAIR_SECRET, encoded);
    return generated;
  }

  return yield* secrets.create(VAPID_KEY_PAIR_SECRET, encoded).pipe(
    Effect.as(generated),
    Effect.catchIf(ServerSecretStore.isSecretStoreError, (error) =>
      ServerSecretStore.isSecretAlreadyExistsError(error)
        ? readStoredKeyPair(secrets).pipe(
            Effect.flatMap((winner) =>
              winner._tag === "valid"
                ? Effect.succeed(winner.keyPair)
                : Effect.fail(
                    new ServerSecretStore.SecretStoreConcurrentReadError({
                      resource: KEY_PAIR_RESOURCE,
                    }),
                  ),
            ),
          )
        : Effect.fail(error),
    ),
  );
});

const resolveKeyPair = Effect.fn("WebPushVapidKeys.resolveKeyPair")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const override = yield* vapidKeyPairOverride.pipe(
    Effect.orElseSucceed(() => ({ publicKey: Option.none(), privateKey: Option.none() })),
  );
  if (Option.isSome(override.publicKey) && Option.isSome(override.privateKey)) {
    const keyPair = {
      publicKey: Redacted.value(override.publicKey.value),
      privateKey: Redacted.value(override.privateKey.value),
    };
    if (isValidVapidKeyPair(keyPair)) {
      return keyPair;
    }
    yield* Effect.logWarning(
      "Ignoring T3CODE_WEB_PUSH_VAPID_PUBLIC_KEY and T3CODE_WEB_PUSH_VAPID_PRIVATE_KEY: they are not a matching P-256 key pair. Using the stored key pair.",
    );
  } else if (Option.isSome(override.publicKey) || Option.isSome(override.privateKey)) {
    yield* Effect.logWarning(
      "Ignoring the Web Push VAPID key override: set both T3CODE_WEB_PUSH_VAPID_PUBLIC_KEY and T3CODE_WEB_PUSH_VAPID_PRIVATE_KEY. Using the stored key pair.",
    );
  }
  return yield* getOrCreateStoredKeyPair(secrets);
});

const resolveSubject = Effect.fn("WebPushVapidKeys.resolveSubject")(function* () {
  const override = yield* subjectOverride.pipe(Effect.orElseSucceed(() => Option.none<string>()));
  if (Option.isNone(override)) {
    return DEFAULT_SUBJECT;
  }
  if (isValidVapidSubject(override.value)) {
    return override.value;
  }
  yield* Effect.logWarning(
    "Ignoring T3CODE_WEB_PUSH_SUBJECT: it must be a mailto: or https: contact on a public host.",
  );
  return DEFAULT_SUBJECT;
});

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const keyPair = yield* resolveKeyPair(secrets);
  const subject = yield* resolveSubject();
  const headers = new Map<string, { readonly header: string; readonly expiresAtSeconds: number }>();

  const authorizationFor = Effect.fn("WebPushVapidKeys.authorizationFor", {
    attributes: routineSpan,
  })(function* (endpoint: string) {
    const audience = URL.parse(endpoint)?.origin;
    if (audience === undefined || audience === "null") {
      // Callers check `isAllowedPushEndpoint` first, so this is a programming error.
      return yield* Effect.die(new TypeError("Web Push endpoint is not an absolute URL."));
    }
    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const cached = headers.get(audience);
    if (cached !== undefined && cached.expiresAtSeconds - nowSeconds >= JWT_RENEW_BEFORE_SECONDS) {
      return cached.header;
    }
    const expiresAtSeconds = nowSeconds + JWT_LIFETIME_SECONDS;
    const jwt = createVapidJwt({ audience, subject, expiresAtSeconds, ...keyPair });
    const header = vapidAuthorizationHeader(jwt, keyPair.publicKey);
    for (const [origin, entry] of headers) {
      if (entry.expiresAtSeconds <= nowSeconds) headers.delete(origin);
    }
    headers.set(audience, { header, expiresAtSeconds });
    return header;
  });

  return WebPushVapidKeys.of({ publicKey: keyPair.publicKey, subject, authorizationFor });
});

export const layer = Layer.effect(WebPushVapidKeys, make);

/** The key pair, or none when it could not be read or stored. */
export class WebPushVapidKeysResult extends Context.Service<
  WebPushVapidKeysResult,
  Option.Option<WebPushVapidKeys["Service"]>
>()("t3/push/WebPushVapidKeys/WebPushVapidKeysResult") {}

// An optional feature must not stop the server, so a failed load turns Web Push off. Layers memoize
// by reference: the environment descriptor and the WebPush service share this one load.
export const layerResult = Layer.effect(
  WebPushVapidKeysResult,
  make.pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Web Push is unavailable: its VAPID key pair could not be loaded.", {
        error: error.message,
      }).pipe(Effect.as(Option.none())),
    ),
  ),
);

/** Whether this process serves Web Push, as its environment descriptor advertises. */
export class WebPushAvailability extends Context.Service<WebPushAvailability, boolean>()(
  "t3/push/WebPushVapidKeys/WebPushAvailability",
) {}

// The running server's answer is its one key load, the same one the WebPush service runs on.
export const layerAvailability = Layer.effect(
  WebPushAvailability,
  Effect.map(WebPushVapidKeysResult, Option.isSome),
).pipe(Layer.provide(layerResult));

// Other commands never serve Web Push, so only the running server creates or replaces the key pair.
export const layerUnavailable = Layer.succeed(WebPushAvailability, false);
