/** Migrations of the positions of edits and deletes (§7.1 *Positions*, §7.4). */
import type { Migration } from "../migration-types.ts";

export const m0056MessageEvents: Migration = {
  // Every edit and delete takes a timeline position of its own (§7.1
  // *Positions*), so a resume replays those made after its cursor even to a
  // message created before it. One row per channel `message.updated` /
  // `message.deleted` and per DM edit or delete re-sent as `dm.message`, at a
  // `seq` from the one space `messages` and `dm_messages` share
  // (`db/tables/message-events.ts`). Edits and deletes made before this
  // migration were never given a position, so nothing is backfilled: a resume
  // still shows them through the current state of a message created after its
  // cursor, as it did before.
  id: "0056_message_events",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS message_events (
        seq        INTEGER PRIMARY KEY,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('updated', 'deleted'))
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_message_events_channel_seq ON message_events (channel_id, seq);",
    );
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_message_events_message ON message_events (message_id);",
    );
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS dm_message_events (
        seq        INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('updated', 'deleted'))
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_dm_message_events_message_seq ON dm_message_events (message_id, seq);",
    );
  },
};
