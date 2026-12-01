import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Earlier builds ran this as upstream migration 121; IF NOT EXISTS lets this ledger adopt their tables.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A Web Push subscription lives only as long as the auth session that registered it, and only
  // for the VAPID key it was made with: a push service rejects pushes signed by any other key.
  yield* sql`
    CREATE TABLE IF NOT EXISTS web_push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      auth_session_id TEXT NOT NULL,
      vapid_public_key TEXT NOT NULL,
      app_origin TEXT,
      titles_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_success_at TEXT,
      last_failure_at TEXT,
      failure_count INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS web_push_subscriptions_auth_session_idx
    ON web_push_subscriptions(auth_session_id)
  `;

  // The last outcome each thread was pushed for, so a restart does not push it again.
  yield* sql`
    CREATE TABLE IF NOT EXISTS web_push_thread_notifications (
      thread_id TEXT PRIMARY KEY,
      notification_key TEXT NOT NULL,
      notified_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
