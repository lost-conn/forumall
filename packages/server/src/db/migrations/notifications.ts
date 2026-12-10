/**
 * Migrations for notification endpoints, the inbound feed, Web Push and preferences. The run order is the
 * `migrations` list in `../migrate.ts`; never edit or rename a shipped one.
 */
import type { Migration } from "../migration-types.ts";

export const m0020NotificationEndpoints: Migration = {
  // Notification webhook endpoints (§10). One row per registered webhook: a
  // local owner asks this provider to deliver a provider-signed webhook to
  // `target` for each subscribed event. `events` is a JSON `string[]`. The
  // owner index backs per-owner listing and the membership-scoped fan-out.
  id: "0020_notification_endpoints",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS notification_endpoints (
        id         TEXT PRIMARY KEY,
        owner      TEXT NOT NULL,
        type       TEXT NOT NULL,
        target     TEXT NOT NULL,
        events     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_notification_endpoints_owner ON notification_endpoints (owner);",
    );
  },
};

export const m0029Notifications: Migration = {
  // Inbound notifications feed (provider-local) — @mentions + thread-replies on
  // a group CHANNEL, one row per (local recipient, triggering message). Two
  // independent nullable timestamps (`seen_at`, `read_at`). The unique
  // (recipient, type, source_message_id) index dedupes; the recipient indexes
  // back the newest-first feed + the unseen counts. Distinct from the §10
  // outbound webhook `notification_endpoints` table. Guarded for re-run.
  id: "0029_notifications",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id                TEXT PRIMARY KEY,
        recipient         TEXT NOT NULL,
        type              TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        channel_id        TEXT NOT NULL,
        group_id          TEXT NOT NULL,
        author            TEXT NOT NULL,
        created_at        INTEGER NOT NULL,
        seen_at           INTEGER,
        read_at           INTEGER
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created ON notifications (recipient, created_at);",
    );
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_notifications_recipient_seen ON notifications (recipient, seen_at);",
    );
    sqlite.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_recipient_type_source ON notifications (recipient, type, source_message_id);",
    );
  },
};

export const m0030Push: Migration = {
  // Web Push (provider-local): the provider's own VAPID P-256 key pair
  // (generate-once, mirrors `provider_keys`) + per-recipient browser push
  // subscriptions. The unique `endpoint` index makes re-subscribe idempotent
  // and backs the 410-cleanup delete; the recipient index backs fan-out.
  // Guarded for re-run.
  id: "0030_push",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS push_keys (
        key_id      TEXT PRIMARY KEY,
        public_key  TEXT NOT NULL,
        private_key TEXT NOT NULL,
        algorithm   TEXT NOT NULL,
        created_at  INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id                TEXT PRIMARY KEY,
        recipient         TEXT NOT NULL,
        endpoint          TEXT NOT NULL,
        p256dh            TEXT NOT NULL,
        auth              TEXT NOT NULL,
        created_at        INTEGER NOT NULL,
        last_delivered_at INTEGER
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint ON push_subscriptions (endpoint);",
    );
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_push_subscriptions_recipient ON push_subscriptions (recipient);",
    );
  },
};

export const m0031NotificationPreferences: Migration = {
  // Per-channel / per-group notification preferences (provider-local). One row
  // per (owner, scope_type, scope_id) holding the recipient's chosen mode
  // (`all` | `mentions` | `none`). A missing row means "inherit": the effective
  // mode resolves channel pref → group pref → default `mentions`. The unique
  // (owner, scope_type, scope_id) index makes the upsert idempotent; the owner
  // index backs the per-owner listing + the `all`-fan-out membership scan.
  // Guarded for re-run.
  id: "0031_notification_preferences",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS notification_preferences (
        id         TEXT PRIMARY KEY,
        owner      TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id   TEXT NOT NULL,
        mode       TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_preferences_owner_scope ON notification_preferences (owner, scope_type, scope_id);",
    );
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_notification_preferences_owner ON notification_preferences (owner);",
    );
  },
};

export const m0052PushSubscriptionsDeviceKey: Migration = {
  // The device key a push subscription belongs to (§10.3). An existing row
  // recorded none, and §10.3 requires a subscription with no recorded key to be
  // deleted or never sent to. Which key registered it cannot be known, not even
  // for a user who has only ever had one key (key rows are never deleted): until
  // 2026-08-12 (ddc9d4b) `subscribe` stored the bare handle of any verified
  // signer, so a remote account with the same handle may have registered the row,
  // signing with a key this provider never held. Every existing row is therefore
  // deleted; a client registers its browser again when it next subscribes. With
  // no row to keep, the table is made anew so the column is NOT NULL. Guarded so
  // a re-run keeps the rows registered since.
  id: "0052_push_subscriptions_device_key",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(push_subscriptions)")
      .all()
      .map((c) => c.name);
    if (cols.includes("device_key_id")) return;
    sqlite.exec(`
      DROP TABLE push_subscriptions;
      CREATE TABLE push_subscriptions (
        id                TEXT PRIMARY KEY,
        recipient         TEXT NOT NULL,
        endpoint          TEXT NOT NULL,
        p256dh            TEXT NOT NULL,
        auth              TEXT NOT NULL,
        device_key_id     TEXT NOT NULL,
        created_at        INTEGER NOT NULL,
        last_delivered_at INTEGER
      ) STRICT;
      CREATE UNIQUE INDEX idx_push_subscriptions_endpoint ON push_subscriptions (endpoint);
      CREATE INDEX idx_push_subscriptions_recipient ON push_subscriptions (recipient);
      CREATE INDEX idx_push_subscriptions_device_key ON push_subscriptions (device_key_id);
    `);
  },
};

export const m0059NotificationsVideo: Migration = {
  // A `missedCall` feed entry's `video` (§10.1). Nullable INTEGER, no default:
  // null on every channel entry, which is every row stored before this. ADD
  // COLUMN is safe on a STRICT table because the column is nullable.
  id: "0059_notifications_video",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(notifications)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("video")) sqlite.exec("ALTER TABLE notifications ADD COLUMN video INTEGER;");
  },
};
