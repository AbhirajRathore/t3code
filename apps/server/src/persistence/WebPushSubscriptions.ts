import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  AuthSessionId,
  NonNegativeInt,
  ThreadId,
  WebPushNotificationTitles,
} from "@t3tools/contracts";

import {
  PersistenceDecodeError,
  toPersistenceSqlError,
  type WebPushSubscriptionRepositoryError,
} from "./Errors.ts";

export const WebPushSubscriptionRecord = Schema.Struct({
  endpoint: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
  authSessionId: AuthSessionId,
  vapidPublicKey: Schema.String,
  appOrigin: Schema.NullOr(Schema.String),
  titles: Schema.NullOr(WebPushNotificationTitles),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  lastSuccessAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastFailureAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  failureCount: NonNegativeInt,
});
export type WebPushSubscriptionRecord = typeof WebPushSubscriptionRecord.Type;

export const UpsertWebPushSubscriptionInput = Schema.Struct({
  endpoint: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
  authSessionId: AuthSessionId,
  vapidPublicKey: Schema.String,
  appOrigin: Schema.NullOr(Schema.String),
  titles: Schema.NullOr(Schema.fromJsonString(WebPushNotificationTitles)),
  /** When the subscription was registered; also its creation time when it is new. */
  at: Schema.DateTimeUtcFromString,
});
export type UpsertWebPushSubscriptionInput = typeof UpsertWebPushSubscriptionInput.Type;

export const WebPushDeliveryInput = Schema.Struct({
  endpoint: Schema.String,
  at: Schema.DateTimeUtcFromString,
});
export type WebPushDeliveryInput = typeof WebPushDeliveryInput.Type;

export const SetThreadNotificationKeyInput = Schema.Struct({
  threadId: ThreadId,
  key: Schema.String,
  at: Schema.DateTimeUtcFromString,
});
export type SetThreadNotificationKeyInput = typeof SetThreadNotificationKeyInput.Type;

/** The fields a delete re-checks, so a registration that changed since it was read is kept. */
export const WebPushSubscriptionMatch = Schema.Struct({
  endpoint: Schema.String,
  authSessionId: AuthSessionId,
  vapidPublicKey: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
});
export type WebPushSubscriptionMatch = typeof WebPushSubscriptionMatch.Type;

export const OwnedWebPushSubscriptionInput = Schema.Struct({
  endpoint: Schema.String,
  authSessionId: AuthSessionId,
});
export type OwnedWebPushSubscriptionInput = typeof OwnedWebPushSubscriptionInput.Type;

const EndpointInput = Schema.Struct({ endpoint: Schema.String });
const EndpointRow = Schema.Struct({ endpoint: Schema.String });
const ThreadIdInput = Schema.Struct({ threadId: ThreadId });

const WebPushSubscriptionRow = Schema.Struct({
  ...WebPushSubscriptionRecord.fields,
  titles: Schema.NullOr(Schema.String),
});

// A row whose titles no longer decode falls back to the default titles instead of hiding the row.
const decodeStoredTitles = Schema.decodeUnknownOption(
  Schema.fromJsonString(WebPushNotificationTitles),
);

function toWebPushSubscriptionRecord(
  row: typeof WebPushSubscriptionRow.Type,
): WebPushSubscriptionRecord {
  return {
    ...row,
    titles: row.titles === null ? null : Option.getOrNull(decodeStoredTitles(row.titles)),
  };
}

function toRepositoryError(method: string, schemaStep: "encodeRequest" | "decodeRows") {
  const operation = `WebPushSubscriptionRepository.${method}`;
  return (cause: unknown): WebPushSubscriptionRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(`${operation}:${schemaStep}`, cause)
      : toPersistenceSqlError(`${operation}:query`)(cause);
}

/**
 * Browsers this environment sends Web Push notifications to, each bound to the auth session that
 * registered it, and the last outcome each thread was pushed for.
 */
export class WebPushSubscriptionRepository extends Context.Service<
  WebPushSubscriptionRepository,
  {
    /** Adds the subscription, or rebinds an existing endpoint and restarts its failure count. */
    readonly upsert: (
      input: UpsertWebPushSubscriptionInput,
    ) => Effect.Effect<void, WebPushSubscriptionRepositoryError>;
    readonly listAll: () => Effect.Effect<
      ReadonlyArray<WebPushSubscriptionRecord>,
      WebPushSubscriptionRepositoryError
    >;
    readonly getByEndpoint: (
      endpoint: string,
    ) => Effect.Effect<
      Option.Option<WebPushSubscriptionRecord>,
      WebPushSubscriptionRepositoryError
    >;
    /**
     * Removes the row only while it still has every value in `match`: a re-registration since it
     * was read (a new session, VAPID key or browser keys) is kept. False when nothing matched.
     */
    readonly removeIfUnchanged: (
      match: WebPushSubscriptionMatch,
    ) => Effect.Effect<boolean, WebPushSubscriptionRepositoryError>;
    /** Removes the row only while `authSessionId` holds it. False when nothing matched. */
    readonly removeOwned: (
      input: OwnedWebPushSubscriptionInput,
    ) => Effect.Effect<boolean, WebPushSubscriptionRepositoryError>;
    /** Returns how many subscriptions were removed. */
    readonly removeBySessionIds: (
      sessionIds: ReadonlyArray<AuthSessionId>,
    ) => Effect.Effect<number, WebPushSubscriptionRepositoryError>;
    readonly markSuccess: (
      input: WebPushDeliveryInput,
    ) => Effect.Effect<void, WebPushSubscriptionRepositoryError>;
    readonly markFailure: (
      input: WebPushDeliveryInput,
    ) => Effect.Effect<void, WebPushSubscriptionRepositoryError>;
    readonly count: () => Effect.Effect<number, WebPushSubscriptionRepositoryError>;
    readonly getThreadNotificationKey: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<string>, WebPushSubscriptionRepositoryError>;
    readonly setThreadNotificationKey: (
      input: SetThreadNotificationKeyInput,
    ) => Effect.Effect<void, WebPushSubscriptionRepositoryError>;
  }
>()("t3/persistence/WebPushSubscriptions/WebPushSubscriptionRepository") {}

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const selectSubscriptions = sql`
    SELECT
      endpoint AS "endpoint",
      p256dh AS "p256dh",
      auth AS "auth",
      auth_session_id AS "authSessionId",
      vapid_public_key AS "vapidPublicKey",
      app_origin AS "appOrigin",
      titles_json AS "titles",
      created_at AS "createdAt",
      updated_at AS "updatedAt",
      last_success_at AS "lastSuccessAt",
      last_failure_at AS "lastFailureAt",
      failure_count AS "failureCount"
    FROM web_push_subscriptions
  `;

  const upsertRow = SqlSchema.void({
    Request: UpsertWebPushSubscriptionInput,
    execute: (input) =>
      sql`
        INSERT INTO web_push_subscriptions (
          endpoint,
          p256dh,
          auth,
          auth_session_id,
          vapid_public_key,
          app_origin,
          titles_json,
          created_at,
          updated_at,
          failure_count
        )
        VALUES (
          ${input.endpoint},
          ${input.p256dh},
          ${input.auth},
          ${input.authSessionId},
          ${input.vapidPublicKey},
          ${input.appOrigin},
          ${input.titles},
          ${input.at},
          ${input.at},
          0
        )
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          auth_session_id = excluded.auth_session_id,
          vapid_public_key = excluded.vapid_public_key,
          app_origin = excluded.app_origin,
          titles_json = excluded.titles_json,
          updated_at = excluded.updated_at,
          failure_count = 0
      `,
  });

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: WebPushSubscriptionRow,
    execute: () => sql`${selectSubscriptions} ORDER BY created_at, endpoint`,
  });

  const getRowByEndpoint = SqlSchema.findOneOption({
    Request: EndpointInput,
    Result: WebPushSubscriptionRow,
    execute: ({ endpoint }) => sql`${selectSubscriptions} WHERE endpoint = ${endpoint}`,
  });

  const removeUnchangedRows = SqlSchema.findAll({
    Request: WebPushSubscriptionMatch,
    Result: EndpointRow,
    execute: (match) =>
      sql`
        DELETE FROM web_push_subscriptions
        WHERE endpoint = ${match.endpoint}
          AND auth_session_id = ${match.authSessionId}
          AND vapid_public_key = ${match.vapidPublicKey}
          AND p256dh = ${match.p256dh}
          AND auth = ${match.auth}
        RETURNING endpoint AS "endpoint"
      `,
  });

  const removeOwnedRows = SqlSchema.findAll({
    Request: OwnedWebPushSubscriptionInput,
    Result: EndpointRow,
    execute: ({ endpoint, authSessionId }) =>
      sql`
        DELETE FROM web_push_subscriptions
        WHERE endpoint = ${endpoint} AND auth_session_id = ${authSessionId}
        RETURNING endpoint AS "endpoint"
      `,
  });

  const removeRowsBySessionIds = SqlSchema.findAll({
    Request: Schema.Array(AuthSessionId),
    Result: EndpointRow,
    execute: (sessionIds) =>
      sql`
        DELETE FROM web_push_subscriptions
        WHERE ${sql.in("auth_session_id", sessionIds)}
        RETURNING endpoint AS "endpoint"
      `,
  });

  const markSuccessRow = SqlSchema.void({
    Request: WebPushDeliveryInput,
    execute: ({ endpoint, at }) =>
      sql`
        UPDATE web_push_subscriptions
        SET last_success_at = ${at}, failure_count = 0
        WHERE endpoint = ${endpoint}
      `,
  });

  const markFailureRow = SqlSchema.void({
    Request: WebPushDeliveryInput,
    execute: ({ endpoint, at }) =>
      sql`
        UPDATE web_push_subscriptions
        SET last_failure_at = ${at}, failure_count = failure_count + 1
        WHERE endpoint = ${endpoint}
      `,
  });

  const countRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ count: NonNegativeInt }),
    execute: () => sql`SELECT COUNT(*) AS "count" FROM web_push_subscriptions`,
  });

  const getThreadNotificationKeyRow = SqlSchema.findOneOption({
    Request: ThreadIdInput,
    Result: Schema.Struct({ notificationKey: Schema.String }),
    execute: ({ threadId }) =>
      sql`
        SELECT notification_key AS "notificationKey"
        FROM web_push_thread_notifications
        WHERE thread_id = ${threadId}
      `,
  });

  const setThreadNotificationKeyRow = SqlSchema.void({
    Request: SetThreadNotificationKeyInput,
    execute: ({ threadId, key, at }) =>
      sql`
        INSERT INTO web_push_thread_notifications (thread_id, notification_key, notified_at)
        VALUES (${threadId}, ${key}, ${at})
        ON CONFLICT (thread_id) DO UPDATE SET
          notification_key = excluded.notification_key,
          notified_at = excluded.notified_at
      `,
  });

  const upsert: WebPushSubscriptionRepository["Service"]["upsert"] = (input) =>
    upsertRow(input).pipe(Effect.mapError(toRepositoryError("upsert", "encodeRequest")));

  const listAll: WebPushSubscriptionRepository["Service"]["listAll"] = () =>
    listRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(toWebPushSubscriptionRecord)),
      Effect.mapError(toRepositoryError("listAll", "decodeRows")),
    );

  const getByEndpoint: WebPushSubscriptionRepository["Service"]["getByEndpoint"] = (endpoint) =>
    getRowByEndpoint({ endpoint }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map(Option.map(toWebPushSubscriptionRecord)),
      Effect.mapError(toRepositoryError("getByEndpoint", "decodeRows")),
    );

  const removeIfUnchanged: WebPushSubscriptionRepository["Service"]["removeIfUnchanged"] = (
    match,
  ) =>
    removeUnchangedRows(match).pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(toRepositoryError("removeIfUnchanged", "decodeRows")),
    );

  const removeOwned: WebPushSubscriptionRepository["Service"]["removeOwned"] = (input) =>
    removeOwnedRows(input).pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(toRepositoryError("removeOwned", "decodeRows")),
    );

  const removeBySessionIds: WebPushSubscriptionRepository["Service"]["removeBySessionIds"] = (
    sessionIds,
  ) =>
    sessionIds.length === 0
      ? Effect.succeed(0)
      : removeRowsBySessionIds(sessionIds).pipe(
          Effect.map((rows) => rows.length),
          Effect.mapError(toRepositoryError("removeBySessionIds", "decodeRows")),
        );

  const markSuccess: WebPushSubscriptionRepository["Service"]["markSuccess"] = (input) =>
    markSuccessRow(input).pipe(Effect.mapError(toRepositoryError("markSuccess", "encodeRequest")));

  const markFailure: WebPushSubscriptionRepository["Service"]["markFailure"] = (input) =>
    markFailureRow(input).pipe(Effect.mapError(toRepositoryError("markFailure", "encodeRequest")));

  const count: WebPushSubscriptionRepository["Service"]["count"] = () =>
    countRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(toRepositoryError("count", "decodeRows")),
    );

  const getThreadNotificationKey: WebPushSubscriptionRepository["Service"]["getThreadNotificationKey"] =
    (threadId) =>
      getThreadNotificationKeyRow({ threadId }).pipe(
        NodeSqliteClient.readOnly,
        Effect.map(Option.map((row) => row.notificationKey)),
        Effect.mapError(toRepositoryError("getThreadNotificationKey", "decodeRows")),
      );

  const setThreadNotificationKey: WebPushSubscriptionRepository["Service"]["setThreadNotificationKey"] =
    (input) =>
      setThreadNotificationKeyRow(input).pipe(
        Effect.mapError(toRepositoryError("setThreadNotificationKey", "encodeRequest")),
      );

  return {
    upsert,
    listAll,
    getByEndpoint,
    removeIfUnchanged,
    removeOwned,
    removeBySessionIds,
    markSuccess,
    markFailure,
    count,
    getThreadNotificationKey,
    setThreadNotificationKey,
  } satisfies WebPushSubscriptionRepository["Service"];
});

export const layer = Layer.effect(WebPushSubscriptionRepository, make);
