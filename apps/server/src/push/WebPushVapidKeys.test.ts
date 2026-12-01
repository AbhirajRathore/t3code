import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { generateVapidKeyPair, isValidVapidKeyPair } from "./webPushCrypto.ts";
import * as WebPushVapidKeys from "./WebPushVapidKeys.ts";

const SECRET_NAME = "web-push-vapid-p256-key-pair";
const PUBLIC_KEY_ENV = "T3CODE_WEB_PUSH_VAPID_PUBLIC_KEY";
const PRIVATE_KEY_ENV = "T3CODE_WEB_PUSH_VAPID_PRIVATE_KEY";
const SUBJECT_ENV = "T3CODE_WEB_PUSH_SUBJECT";
const DEFAULT_SUBJECT = "mailto:t3code-web-push@example.com";

const layerServerSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-web-push-vapid-test-" })),
  );

// An explicit env keeps a developer's own T3CODE_WEB_PUSH_* variables out of the test.
const layerEnv = (env: Record<string, string> = {}) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env }));

const captureWarnings = () => {
  const warnings: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(message));
  });
  return { warnings, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

// Fresh, so each call reads the secret store again instead of reusing a memoized build.
const buildVapidKeys = WebPushVapidKeys.WebPushVapidKeys.pipe(
  Effect.provide(Layer.fresh(WebPushVapidKeys.layer)),
);

const readStoredKeyPair = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return Option.map(
    yield* secrets.get(SECRET_NAME),
    (bytes) => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
  );
});

const parseAuthorization = (header: string) => {
  const match = /^vapid t=([^,]+), k=(.+)$/u.exec(header);
  assert.isNotNull(match);
  const [, jwt = "", k = ""] = match ?? [];
  const [, claims = ""] = jwt.split(".");
  return {
    jwt,
    k,
    claims: JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as {
      readonly aud: string;
      readonly exp: number;
      readonly sub: string;
    },
  };
};

const unusedSecretStoreOperation = () => Effect.die("unused secret-store operation");

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("WebPushVapidKeys", (it) => {
  it.effect("generates a key pair once and reuses it on the next layer build", () =>
    Effect.gen(function* () {
      const first = yield* buildVapidKeys;
      const second = yield* buildVapidKeys;

      assert.strictEqual(second.publicKey, first.publicKey);
      assert.strictEqual(first.subject, DEFAULT_SUBJECT);
      const stored = yield* readStoredKeyPair;
      assert.isTrue(Option.isSome(stored));
      const keyPair = Option.getOrThrow(stored) as { publicKey: string; privateKey: string };
      assert.strictEqual(keyPair.publicKey, first.publicKey);
      assert.isTrue(isValidVapidKeyPair(keyPair));
    }).pipe(Effect.provide(Layer.mergeAll(layerServerSecretStore(), layerEnv()))),
  );

  it.effect("uses a valid env key pair instead of the stored one", () => {
    const override = generateVapidKeyPair();
    return Effect.gen(function* () {
      const keys = yield* buildVapidKeys;

      assert.strictEqual(keys.publicKey, override.publicKey);
      assert.isTrue(Option.isNone(yield* readStoredKeyPair));
      const { k } = parseAuthorization(
        yield* keys.authorizationFor("https://web.push.apple.com/abc"),
      );
      assert.strictEqual(k, override.publicKey);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerSecretStore(),
          layerEnv({
            [PUBLIC_KEY_ENV]: ` ${override.publicKey}\n`,
            [PRIVATE_KEY_ENV]: override.privateKey,
          }),
        ),
      ),
    );
  });

  it.effect("falls back to the stored key pair when the env override is half set", () => {
    const override = generateVapidKeyPair();
    const { warnings, layer: logLayer } = captureWarnings();
    return Effect.gen(function* () {
      const keys = yield* buildVapidKeys;

      assert.notStrictEqual(keys.publicKey, override.publicKey);
      const stored = Option.getOrThrow(yield* readStoredKeyPair) as { publicKey: string };
      assert.strictEqual(keys.publicKey, stored.publicKey);
      assert.strictEqual(warnings.length, 1);
      assert.include(warnings[0], PRIVATE_KEY_ENV);
      assert.notInclude(warnings[0], override.publicKey);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerSecretStore(),
          layerEnv({ [PUBLIC_KEY_ENV]: override.publicKey }),
          logLayer,
        ),
      ),
    );
  });

  it.effect("falls back to the stored key pair when the env keys do not match", () => {
    const override = generateVapidKeyPair();
    const other = generateVapidKeyPair();
    const { warnings, layer: logLayer } = captureWarnings();
    return Effect.gen(function* () {
      const keys = yield* buildVapidKeys;

      assert.notStrictEqual(keys.publicKey, override.publicKey);
      const stored = Option.getOrThrow(yield* readStoredKeyPair) as { publicKey: string };
      assert.strictEqual(keys.publicKey, stored.publicKey);
      assert.strictEqual(warnings.length, 1);
      assert.notInclude(warnings[0], other.privateKey);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerServerSecretStore(),
          layerEnv({
            [PUBLIC_KEY_ENV]: override.publicKey,
            [PRIVATE_KEY_ENV]: other.privateKey,
          }),
          logLayer,
        ),
      ),
    );
  });

  it.effect("replaces a stored key pair that no longer reads as a valid pair", () => {
    const { warnings, layer: logLayer } = captureWarnings();
    return Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const stale = generateVapidKeyPair();
      yield* secrets.set(
        SECRET_NAME,
        new TextEncoder().encode(
          JSON.stringify({
            publicKey: generateVapidKeyPair().publicKey,
            privateKey: stale.privateKey,
          }),
        ),
      );

      const keys = yield* buildVapidKeys;

      assert.notStrictEqual(keys.publicKey, stale.publicKey);
      const stored = Option.getOrThrow(yield* readStoredKeyPair) as {
        publicKey: string;
        privateKey: string;
      };
      assert.strictEqual(stored.publicKey, keys.publicKey);
      assert.isTrue(isValidVapidKeyPair(stored));
      assert.strictEqual(warnings.length, 1);
    }).pipe(Effect.provide(Layer.mergeAll(layerServerSecretStore(), layerEnv(), logLayer)));
  });

  it.effect("uses the key pair a concurrent creator stored first", () => {
    const winner = generateVapidKeyPair();
    let createAttempted = false;
    const secretStore = {
      get: (name) =>
        Effect.sync(() =>
          name === SECRET_NAME && createAttempted
            ? Option.some(new TextEncoder().encode(JSON.stringify(winner)))
            : Option.none(),
        ),
      set: unusedSecretStoreOperation,
      create: () =>
        Effect.sync(() => {
          createAttempted = true;
        }).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              new ServerSecretStore.SecretStorePersistError({
                resource: "Web Push VAPID key pair",
                cause: PlatformError.systemError({
                  _tag: "AlreadyExists",
                  module: "FileSystem",
                  method: "open",
                  pathOrDescriptor: `${SECRET_NAME}.bin`,
                }),
              }),
            ),
          ),
        ),
      getOrCreateRandom: unusedSecretStoreOperation,
      remove: unusedSecretStoreOperation,
    } satisfies ServerSecretStore.ServerSecretStore["Service"];

    return Effect.gen(function* () {
      const keys = yield* buildVapidKeys;

      assert.isTrue(createAttempted);
      assert.strictEqual(keys.publicKey, winner.publicKey);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(ServerSecretStore.ServerSecretStore, secretStore), layerEnv()),
      ),
    );
  });

  it.effect("uses a valid subject override and ignores an invalid one", () =>
    Effect.gen(function* () {
      const custom = yield* buildVapidKeys.pipe(
        Effect.provide(layerEnv({ [SUBJECT_ENV]: " https://example.com/contact " })),
      );
      const local = yield* buildVapidKeys.pipe(
        Effect.provide(layerEnv({ [SUBJECT_ENV]: "mailto:me@localhost" })),
      );

      assert.strictEqual(custom.subject, "https://example.com/contact");
      assert.strictEqual(
        parseAuthorization(yield* custom.authorizationFor("https://web.push.apple.com/abc")).claims
          .sub,
        "https://example.com/contact",
      );
      assert.strictEqual(local.subject, DEFAULT_SUBJECT);
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("caches one JWT per push service origin and renews it with under an hour left", () =>
    Effect.gen(function* () {
      const keys = yield* buildVapidKeys;
      const startSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);

      const apple = yield* keys.authorizationFor("https://web.push.apple.com/one");
      const appleOtherDevice = yield* keys.authorizationFor("https://web.push.apple.com:443/two");
      const google = yield* keys.authorizationFor("https://fcm.googleapis.com/fcm/send/three");

      assert.strictEqual(appleOtherDevice, apple);
      assert.notStrictEqual(google, apple);
      assert.deepStrictEqual(parseAuthorization(apple).claims, {
        aud: "https://web.push.apple.com",
        exp: startSeconds + 12 * 60 * 60,
        sub: DEFAULT_SUBJECT,
      });
      assert.strictEqual(parseAuthorization(google).claims.aud, "https://fcm.googleapis.com");
      assert.strictEqual(parseAuthorization(apple).k, keys.publicKey);

      yield* TestClock.adjust("11 hours");
      assert.strictEqual(yield* keys.authorizationFor("https://web.push.apple.com/one"), apple);

      yield* TestClock.adjust("1 second");
      const renewed = yield* keys.authorizationFor("https://web.push.apple.com/one");
      assert.notStrictEqual(renewed, apple);
      assert.strictEqual(
        parseAuthorization(renewed).claims.exp,
        startSeconds + 11 * 60 * 60 + 1 + 12 * 60 * 60,
      );
    }).pipe(Effect.provide(Layer.mergeAll(layerServerSecretStore(), layerEnv()))),
  );
});
