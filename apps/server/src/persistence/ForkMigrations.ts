import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ForkMigration0001 from "./ForkMigrations/001_WebPushSubscriptions.ts";

// This fork's schema keeps its own ledger. Upstream's migrator skips every id up to the highest
// it recorded, so a fork migration in effect_sql_migrations hides upstream's later one with that id.
export const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [[1, "WebPushSubscriptions", ForkMigration0001]] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

// Earlier builds of this fork recorded fork migration 1 as upstream 121, an id upstream now uses.
const retiredUpstreamMigration = { id: 121, name: "WebPushSubscriptions" } as const;

const hasTable = Effect.fn("ForkMigrations.hasTable")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  return rows.length > 0;
});

/** Fork migrations the fork ledger has not recorded, oldest first. */
export const pendingForkMigrations = Effect.fn("pendingForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* hasTable(FORK_MIGRATIONS_TABLE))) return forkMigrationManifest;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  return forkMigrationManifest.filter(([id]) => id > (latest?.id ?? 0));
});

const hasRetiredUpstreamMigration = Effect.fn("hasRetiredUpstreamMigration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* hasTable("effect_sql_migrations"))) return false;
  const rows = yield* sql`
    SELECT 1 FROM effect_sql_migrations
    WHERE migration_id = ${retiredUpstreamMigration.id} AND name = ${retiredUpstreamMigration.name}
  `;
  return rows.length > 0;
});

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  return (yield* pendingForkMigrations()).length > 0 || (yield* hasRetiredUpstreamMigration());
});

/** Frees the retired upstream id before upstream checks its history. Only the ledger row goes:
 * the tables stay, and fork migration 1 records them on its next run without recreating them. */
export const releaseRetiredUpstreamMigration = Effect.fn("releaseRetiredUpstreamMigration")(
  function* () {
    // Read first, so a database without the row takes no write lock.
    if (!(yield* hasRetiredUpstreamMigration())) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      DELETE FROM effect_sql_migrations
      WHERE migration_id = ${retiredUpstreamMigration.id} AND name = ${retiredUpstreamMigration.name}
    `;
  },
);

const migrate = Migrator.make({});

/** Runs the pending fork migrations up to `throughId`, recording them in the fork ledger. */
export const runForkMigrationsThrough = (throughId: number) =>
  migrate({
    table: FORK_MIGRATIONS_TABLE,
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries
          .filter(([id]) => id <= throughId)
          .map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
