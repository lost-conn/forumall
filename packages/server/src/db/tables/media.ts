/**
 * The upload lifecycle tables (spec §5.8 *Revocation*); the uploads themselves
 * are `media` (`messages.ts`). Created by migration 0049.
 */
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { media } from "./messages.ts";

/**
 * One row per use of an upload by a message or profile this provider holds.
 * Written only by the triggers of `db/media-references.ts`. The foreign key is
 * the last safeguard: the database refuses to delete a referenced upload. An
 * `ownOnly` row of another actor is not a reference, but becomes one if the
 * upload changes hands (guest claim and merge).
 */
export const mediaReferences = sqliteTable(
  "media_references",
  {
    /** The upload used. */
    mediaId: text("media_id")
      .notNull()
      .references(() => media.id),
    /** Which kind of thing uses it (`MEDIA_SOURCES`), e.g. `message`. */
    source: text("source").notNull(),
    /** The key of the row that uses it, e.g. the message id. */
    sourceId: text("source_id").notNull(),
    /** Counts only while `actor` owns the upload (a message, a reaction). */
    ownOnly: integer("own_only", { mode: "boolean" }).notNull(),
    /** The actor whose use this is (`handle@domain`); null = not one user's. */
    actor: text("actor"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.mediaId, t.source, t.sourceId] }),
    sourceIdx: index("idx_media_references_source").on(t.source, t.sourceId),
  }),
);

/**
 * The authorities this provider has issued upload URLs under: every DOMAIN it
 * has booted with. An image field counts as a reference under any of them.
 */
export const mediaAuthorities = sqliteTable("media_authorities", {
  authority: text("authority").primaryKey(),
});

/**
 * Removed uploads whose blob is still to be deleted. Written in the transaction
 * that deletes the `media` row and cleared once the blob is gone, so a crash or
 * a storage error in between loses track of no file.
 */
export const mediaRemovals = sqliteTable("media_removals", {
  /** The removed upload's id: its blob's key in the storage backend. */
  id: text("id").primaryKey(),
  /** When the upload was removed (epoch millis). */
  removedAt: integer("removed_at", { mode: "number" }).notNull(),
});
