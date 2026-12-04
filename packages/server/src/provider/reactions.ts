/**
 * Reaction storage + canonical-shape mapping (spec §5.3, §7.1 "Reactions").
 *
 * Owns the persistence helpers the reactions WS commands + REST endpoints build
 * on, keeping the transport layers thin: row ↔ canonical `Reaction` translation,
 * the idempotent add, the remove, and the keyset-paginated per-message listing
 * (§7.1 history / late-joiners). Authorization (channel visibility, message
 * existence) is the caller's responsibility — this module owns the `reactions`
 * row lifecycle only.
 *
 * ## The one-per-(message, author, key) rule (§5.3)
 * A user may hold at most ONE reaction per `key` per message. {@link addReaction}
 * is idempotent against the unique `(message_id, author, key)` index: a repeat
 * add returns the EXISTING reaction (same `id`) rather than inserting a
 * duplicate. OFSCP v0.1 stores no server-aggregated count — two different users
 * adding the same key yield two rows, and clients aggregate the total from the
 * reaction objects / `reaction.added`/`reaction.removed` events.
 *
 * ## Pagination
 * {@link listReactions} pages over the keyset `(created_at, id)` — a stable
 * total order (the unique `id` breaks `created_at` ties) — with the shared
 * `keyset-page.ts` pager, in either §7.2 `direction`. The canonical
 * `Reaction.reference` is always `{ type: "message", id: <messageId> }`,
 * re-derived here from the stored `message_id`.
 */
import { type Reaction, ReactionSchema, rfc3339Timestamp } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import { type ReactionRow, reactions } from "../db/schema.ts";
import {
  type KeysetPageInfo,
  type KeysetPageOptions,
  keysetPage,
  keysetQuery,
} from "./keyset-page.ts";
import { issuedUrl } from "./media-url.ts";

/** `id` prefix per the §5.3 wire examples (`rct_…`). */
const REACTION_ID_PREFIX = "rct_";
/** Random bytes of entropy for a reaction id (16 = 128 bits). */
const REACTION_ID_BYTES = 16;

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Mint a provider-generated reaction id (`rct_<base64url>`). */
function mintReactionId(): string {
  const raw = new Uint8Array(REACTION_ID_BYTES);
  crypto.getRandomValues(raw);
  return `${REACTION_ID_PREFIX}${toBase64Url(raw)}`;
}

/**
 * Map a stored row to the canonical, schema-valid `Reaction` (§5.3). The
 * `reference` is always `{ type: "message", id: <messageId> }`; `unicode`/`image`
 * are surfaced only when set. Messages/reactions carry no first-class metadata
 * field yet, so an empty list keeps the shape valid + forward-compatible.
 */
export function rowToReaction(row: ReactionRow): Reaction {
  return ReactionSchema.parse({
    id: row.id,
    author: row.author,
    key: row.key,
    ...(row.unicode != null ? { unicode: row.unicode } : {}),
    ...(row.image != null ? { image: row.image } : {}),
    reference: { type: "message", id: row.messageId },
    createdAt: rfc3339Timestamp(new Date(row.createdAt)),
    metadata: [],
  });
}

/** The raw row for (message, author, key), or `null` if the user hasn't reacted. */
function getReactionRow(
  db: Db,
  messageId: string,
  author: string,
  key: string,
): ReactionRow | null {
  return (
    db.drizzle
      .select()
      .from(reactions)
      .where(
        and(
          eq(reactions.messageId, messageId),
          eq(reactions.author, author),
          eq(reactions.key, key),
        ),
      )
      .limit(1)
      .all()[0] ?? null
  );
}

/** Arguments to {@link addReaction}. */
export interface AddReactionInput {
  readonly messageId: string;
  readonly channelId: string;
  readonly groupId: string;
  /** Reacting actor (`handle@domain`). */
  readonly author: string;
  readonly key: string;
  readonly unicode?: string;
  readonly image?: string;
}

/**
 * What {@link addReaction} did: the canonical `Reaction` now stored, and
 * whether this call created it (`false` for a repeated add, §7.1).
 */
export interface AddReactionResult {
  readonly reaction: Reaction;
  readonly created: boolean;
}

/**
 * Add `author`'s reaction `key` to a message, idempotently (§5.3, §7.1 "A
 * repeated add"). If the user already holds that key on the message, the
 * EXISTING reaction is returned unchanged (same `id`, `createdAt`, `unicode`
 * and `image`; no duplicate row) with `created: false`; otherwise a new row is
 * inserted. Authorization (channel visibility, message existence) is the
 * caller's responsibility.
 */
export function addReaction(db: Db, input: AddReactionInput): AddReactionResult {
  const existing = getReactionRow(db, input.messageId, input.author, input.key);
  if (existing) return { reaction: rowToReaction(existing), created: false };

  const row: ReactionRow = {
    id: mintReactionId(),
    messageId: input.messageId,
    channelId: input.channelId,
    groupId: input.groupId,
    author: input.author,
    key: input.key,
    unicode: input.unicode ?? null,
    image: input.image !== undefined ? issuedUrl(db, input.image) : null,
    createdAt: Date.now(),
  };
  try {
    db.drizzle.insert(reactions).values(row).run();
  } catch (err) {
    // Idempotency race: a concurrent add won the unique (message, author, key)
    // index. Fall back to the row it inserted and return that.
    if (isUniqueViolation(err)) {
      const winner = getReactionRow(db, input.messageId, input.author, input.key);
      if (winner) return { reaction: rowToReaction(winner), created: false };
    }
    throw err;
  }
  return { reaction: rowToReaction(row), created: true };
}

/**
 * Remove `author`'s reaction `key` from a message. Returns `true` if a reaction
 * was removed, `false` if none existed (idempotent remove). Authorization is the
 * caller's responsibility.
 */
export function removeReaction(db: Db, messageId: string, author: string, key: string): boolean {
  const existing = getReactionRow(db, messageId, author, key);
  if (!existing) return false;
  db.drizzle
    .delete(reactions)
    .where(
      and(eq(reactions.messageId, messageId), eq(reactions.author, author), eq(reactions.key, key)),
    )
    .run();
  return true;
}

/** A page of reactions plus the §7.2 cursor pair. */
export interface ReactionPage {
  readonly items: Reaction[];
  readonly page: KeysetPageInfo;
}

/**
 * One §7.2 page of the reactions to `messageId` in `channelId` (§7.1 history /
 * late joiners), ordered by `(createdAt, id)`: `backward` (the default) lists
 * the newest reaction first, `forward` the oldest first. A malformed `cursor`
 * reads as none. The caller first checks that the channel holds the message
 * (`requireChannelMessage`); the channel filter here keeps a listing to that
 * channel's reactions even so.
 */
export function listReactions(
  db: Db,
  channelId: string,
  messageId: string,
  opts: KeysetPageOptions,
): ReactionPage {
  const query = keysetQuery(reactions.createdAt, reactions.id, opts);
  const rows = db.drizzle
    .select()
    .from(reactions)
    .where(and(eq(reactions.channelId, channelId), eq(reactions.messageId, messageId), query.where))
    .orderBy(...query.orderBy)
    .limit(query.fetch)
    .all();
  const { rows: pageRows, page } = keysetPage(rows, query, (r) => ({ t: r.createdAt, id: r.id }));
  return { items: pageRows.map(rowToReaction), page };
}

/** Whether `err` is a SQLite UNIQUE-constraint violation (idempotency race). */
function isUniqueViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message);
}
