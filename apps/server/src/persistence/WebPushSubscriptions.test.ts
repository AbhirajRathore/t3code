import { AuthSessionId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError } from "./Errors.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import * as WebPushSubscriptions from "./WebPushSubscriptions.ts";

const layer = WebPushSubscriptions.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const sessionA = AuthSessionId.make("session-a");
const sessionB = AuthSessionId.make("session-b");
const registeredAt = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const reregisteredAt = DateTime.makeUnsafe("2026-11-02T00:00:00.000Z");
const deliveredAt = DateTime.makeUnsafe("2026-11-03T00:00:00.000Z");
const failedAt = DateTime.makeUnsafe("2026-11-04T00:00:00.000Z");
const titles = {
  completed: "Fertig",
  failed: "Fehlgeschlagen",
  approval: "Freigabe nötig",
  input: "Eingabe nötig",
};

const subscription = (endpoint: string, authSessionId = sessionA) => ({
  endpoint,
  p256dh: `p256dh-${endpoint}`,
  auth: `auth-${endpoint}`,
  authSessionId,
  vapidPublicKey: "vapid-key-1",
  appOrigin: null,
  titles: null,
  at: registeredAt,
});

describe("WebPushSubscriptionRepository", () => {
  it.effect("re-registering an endpoint rebinds it but keeps when it was first registered", () =>
    Effect.gen(function* () {
      const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
      const endpoint = "https://web.push.apple.com/one";

      yield* repository.upsert(subscription(endpoint));
      yield* repository.markSuccess({ endpoint, at: deliveredAt });
      yield* repository.markFailure({ endpoint, at: failedAt });
      yield* repository.markFailure({ endpoint, at: failedAt });
      assert.strictEqual(
        Option.getOrThrow(yield* repository.getByEndpoint(endpoint)).failureCount,
        2,
      );

      yield* repository.upsert({
        endpoint,
        p256dh: "p256dh-new",
        auth: "auth-new",
        authSessionId: sessionB,
        vapidPublicKey: "vapid-key-2",
        appOrigin: "https://box.tailnet.ts.net",
        titles,
        at: reregisteredAt,
      });

      assert.deepStrictEqual(yield* repository.listAll(), [
        {
          endpoint,
          p256dh: "p256dh-new",
          auth: "auth-new",
          authSessionId: sessionB,
          vapidPublicKey: "vapid-key-2",
          appOrigin: "https://box.tailnet.ts.net",
          titles,
          createdAt: registeredAt,
          updatedAt: reregisteredAt,
          lastSuccessAt: deliveredAt,
          lastFailureAt: failedAt,
          failureCount: 0,
        },
      ]);
      assert.strictEqual(yield* repository.count(), 1);

      yield* repository.markFailure({ endpoint, at: failedAt });
      yield* repository.markSuccess({ endpoint, at: deliveredAt });
      assert.strictEqual(
        Option.getOrThrow(yield* repository.getByEndpoint(endpoint)).failureCount,
        0,
      );
      yield* repository.markSuccess({
        endpoint: "https://web.push.apple.com/gone",
        at: deliveredAt,
      });
      assert.isTrue(
        Option.isNone(yield* repository.getByEndpoint("https://web.push.apple.com/gone")),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("removes subscriptions by owner and by the sessions that registered them", () =>
    Effect.gen(function* () {
      const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
      const endpointB = "https://fcm.googleapis.com/b1";
      yield* repository.upsert(subscription("https://web.push.apple.com/a1"));
      yield* repository.upsert(subscription("https://web.push.apple.com/a2"));
      yield* repository.upsert(subscription(endpointB, sessionB));
      yield* repository.upsert(
        subscription("https://fcm.googleapis.com/c1", AuthSessionId.make("session-c")),
      );

      assert.strictEqual(yield* repository.removeBySessionIds([]), 0);
      assert.strictEqual(yield* repository.removeBySessionIds([sessionA]), 2);
      assert.strictEqual(yield* repository.removeBySessionIds([sessionA]), 0);
      const owned = { endpoint: endpointB, authSessionId: sessionB };
      assert.isFalse(yield* repository.removeOwned({ ...owned, authSessionId: sessionA }));
      assert.isTrue(yield* repository.removeOwned(owned));
      assert.isFalse(yield* repository.removeOwned(owned));
      assert.deepStrictEqual(
        (yield* repository.listAll()).map((row) => row.endpoint),
        ["https://fcm.googleapis.com/c1"],
      );
      assert.strictEqual(yield* repository.count(), 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a row that was re-registered after it was read", () =>
    Effect.gen(function* () {
      const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
      const endpoint = "https://web.push.apple.com/re-paired";
      const registered = subscription(endpoint);
      yield* repository.upsert(registered);
      const read = Option.getOrThrow(yield* repository.getByEndpoint(endpoint));

      // Each field a re-registration can change on its own.
      for (const changed of [
        { authSessionId: sessionB },
        { vapidPublicKey: "vapid-key-2" },
        { p256dh: "p256dh-new" },
        { auth: "auth-new" },
      ]) {
        yield* repository.upsert({ ...registered, ...changed, at: reregisteredAt });
        assert.isFalse(yield* repository.removeIfUnchanged(read));
        assert.deepInclude(Option.getOrThrow(yield* repository.getByEndpoint(endpoint)), changed);
      }

      yield* repository.upsert(registered);
      assert.isTrue(yield* repository.removeIfUnchanged(read));
      assert.isTrue(Option.isNone(yield* repository.getByEndpoint(endpoint)));
      assert.isFalse(yield* repository.removeIfUnchanged(read));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads stored titles that no longer decode as the defaults", () =>
    Effect.gen(function* () {
      const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
      const sql = yield* SqlClient.SqlClient;
      const stored = {
        "https://web.push.apple.com/malformed": "{not json",
        "https://web.push.apple.com/partial": JSON.stringify({ completed: "Done" }),
        "https://web.push.apple.com/blank": JSON.stringify({ ...titles, failed: "   " }),
        "https://web.push.apple.com/valid": JSON.stringify(titles),
      };
      for (const [endpoint, titlesJson] of Object.entries(stored)) {
        yield* repository.upsert(subscription(endpoint));
        yield* sql`
          UPDATE web_push_subscriptions SET titles_json = ${titlesJson} WHERE endpoint = ${endpoint}
        `;
      }

      assert.deepStrictEqual(
        Object.fromEntries((yield* repository.listAll()).map((row) => [row.endpoint, row.titles])),
        {
          "https://web.push.apple.com/malformed": null,
          "https://web.push.apple.com/partial": null,
          "https://web.push.apple.com/blank": null,
          "https://web.push.apple.com/valid": titles,
        },
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reports a corrupt row without copying its endpoint into the error", () =>
    Effect.gen(function* () {
      const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
      const sql = yield* SqlClient.SqlClient;
      const endpoint = "https://web.push.apple.com/endpoint-secret-sentinel";
      yield* repository.upsert(subscription(endpoint));
      yield* sql`UPDATE web_push_subscriptions SET created_at = 'not a date'`;

      const error = yield* Effect.flip(repository.listAll());
      assert.instanceOf(error, PersistenceDecodeError);
      assert.strictEqual(error.operation, "WebPushSubscriptionRepository.listAll:decodeRows");
      assert.notInclude(error.message, "endpoint-secret-sentinel");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("remembers the last notification key per thread", () =>
    Effect.gen(function* () {
      const repository = yield* WebPushSubscriptions.WebPushSubscriptionRepository;
      const threadId = ThreadId.make("thread-1");

      assert.isTrue(Option.isNone(yield* repository.getThreadNotificationKey(threadId)));
      yield* repository.setThreadNotificationKey({
        threadId,
        key: "completed:run-1",
        at: registeredAt,
      });
      yield* repository.setThreadNotificationKey({
        threadId,
        key: "approval:request-1",
        at: reregisteredAt,
      });

      assert.deepStrictEqual(
        yield* repository.getThreadNotificationKey(threadId),
        Option.some("approval:request-1"),
      );
      assert.isTrue(
        Option.isNone(yield* repository.getThreadNotificationKey(ThreadId.make("thread-2"))),
      );
    }).pipe(Effect.provide(layer)),
  );
});
