import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import {
  FORK_MIGRATIONS_TABLE,
  forkMigrationManifest,
  runForkMigrationsThrough,
} from "./ForkMigrations.ts";
import WebPushSubscriptions from "./ForkMigrations/001_WebPushSubscriptions.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";

const LAST_UPSTREAM_ID_BEFORE_FORK_LEDGER = 120;

const ledger = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row) => [row.migration_id, row.name] as const);
  });

const webPushTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('web_push_subscriptions', 'web_push_thread_notifications', ${FORK_MIGRATIONS_TABLE})
    ORDER BY name
  `;
  return rows.map((row) => row.name);
});

// What builds before the fork ledger left behind: web push recorded in upstream's ledger as 121.
const seedRetiredWebPush = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: LAST_UPSTREAM_ID_BEFORE_FORK_LEDGER });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({ "121_WebPushSubscriptions": WebPushSubscriptions }),
  });
  yield* sql`
    INSERT INTO web_push_subscriptions
      (endpoint, p256dh, auth, auth_session_id, vapid_public_key, created_at, updated_at)
    VALUES
      ('https://push.example.test/device-1', 'p256dh-key', 'auth-secret', 'session-1',
        'vapid-public-key', '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')
  `;
  yield* sql`
    INSERT INTO web_push_thread_notifications (thread_id, notification_key, notified_at)
    VALUES ('thread-1', 'completed:turn-1', '2026-11-30T00:00:00.000Z')
  `;
});

const upstreamSince = (id: number) => migrationManifest.filter(([upstreamId]) => upstreamId > id);

describe("fork migrations", () => {
  it.effect("gives a new database the web push tables and both ledgers, then changes nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
      assert.deepStrictEqual(yield* webPushTables, [
        FORK_MIGRATIONS_TABLE,
        "web_push_subscriptions",
        "web_push_thread_notifications",
      ]);
      assert.isFalse(yield* hasPendingMigrations());

      // query_only fails any write, so the re-run only reads.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* ledger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves the fork's tables out of a run capped at an upstream id", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 54 });

      assert.deepStrictEqual(yield* webPushTables, []);
      assert.isTrue(yield* hasPendingMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("counts a database missing a fork migration as pending", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)}`;

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* ledger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("moves web push from upstream's id 121 to the fork ledger and keeps its rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRetiredWebPush;
      const subscriptions = yield* sql`SELECT * FROM web_push_subscriptions`;
      const notifications = yield* sql`SELECT * FROM web_push_thread_notifications`;
      assert.isTrue(yield* hasPendingMigrations());

      assert.deepStrictEqual(
        yield* runMigrations(),
        upstreamSince(LAST_UPSTREAM_ID_BEFORE_FORK_LEDGER),
      );

      assert.deepStrictEqual(yield* sql`SELECT * FROM web_push_subscriptions`, subscriptions);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM web_push_thread_notifications`,
        notifications,
      );
      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("lets upstream's next migration run once web push has left its ledger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRetiredWebPush;
      yield* runMigrations();

      // Until the next upstream merge brings upstream's own 121, its next id is the retired one.
      const nextUpstreamId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
      const nextUpstreamMigration = Effect.asVoid(sql`CREATE TABLE next_upstream_marker (id TEXT)`);
      assert.deepStrictEqual(
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            [`${nextUpstreamId}_AgentFeedbackErrorCode`]: nextUpstreamMigration,
          }),
        }),
        [[nextUpstreamId, "AgentFeedbackErrorCode"]],
      );
      assert.lengthOf(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'next_upstream_marker'`,
        1,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("releases id 121 again after an older build recorded it once more", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: LAST_UPSTREAM_ID_BEFORE_FORK_LEDGER });
      yield* runForkMigrationsThrough(1);
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({ "121_WebPushSubscriptions": WebPushSubscriptions }),
      });
      const messages: Array<string> = [];
      const logger = Logger.make((options) => {
        messages.push(String(options.message));
      });

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
        upstreamSince(LAST_UPSTREAM_ID_BEFORE_FORK_LEDGER),
      );

      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
      // The desktop treats a started line without a finished one as an upgrade still running.
      assert.deepStrictEqual(
        messages.filter(
          (message) =>
            message === DATABASE_MIGRATIONS_STARTED_MESSAGE ||
            message === DATABASE_MIGRATIONS_FINISHED_MESSAGE,
        ),
        [DATABASE_MIGRATIONS_STARTED_MESSAGE, DATABASE_MIGRATIONS_FINISHED_MESSAGE],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

it.effect("registers every fork migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "ForkMigrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      forkMigrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
