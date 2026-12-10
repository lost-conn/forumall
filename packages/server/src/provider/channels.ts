/**
 * Channel storage + canonical-shape mapping (spec §5.2, §5.5).
 *
 * Owns the persistence helpers the `/api/groups/:groupId/channels` router builds
 * on, keeping the HTTP layer thin: row ↔ canonical `Channel` translation,
 * default application on create, partial update (with `type` held immutable),
 * deletion, and the group-scoped channel listing. The group-membership /
 * permission resolver (`provider/permissions.ts`) is consulted by the HTTP layer
 * for authorization; this module owns the `channels` row lifecycle only.
 *
 * {@link canViewChannel} is the single decision for "may this actor read this
 * channel" (tier + group tier + the optional per-channel `view` override,
 * §5.2.1, §11.3) — messaging, WS subscribe, and read-markers all reuse it, and
 * {@link getReadableChannel} wraps it for every request that names a channel.
 * It delegates the tier-only half of that question to {@link channelVisibleTo}.
 */
import {
  type CallSummary,
  type Channel,
  type ChannelCreateRequest,
  type ChannelPermissions,
  ChannelSchema,
  type ChannelType,
  type ChannelUpdateRequest,
  INACTIVE_CALL_SUMMARY,
  type MetadataList,
  rfc3339Timestamp,
} from "@forumall/shared";
import { eq } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import { type ChannelRow, channels, messages, reactions } from "../db/schema.ts";
import { getGroupRow } from "./groups.ts";
import { getMembership, roleListed } from "./permissions.ts";
import { isPublicTier, tierReadableBy } from "./tiers.ts";
import { deleteChannelEvents } from "./timeline-events.ts";

/** `id` prefix per the §5.2 wire examples (`chn_…`). */
const CHANNEL_ID_PREFIX = "chn_";
/** Random bytes of entropy for a channel id (16 = 128 bits). */
const CHANNEL_ID_BYTES = 16;

/** RECOMMENDED defaults when create-request fields are omitted (§5.5). */
const DEFAULT_TIER = "private";

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Mint a provider-generated channel id (`chn_<base64url>`). */
function mintChannelId(): string {
  const raw = new Uint8Array(CHANNEL_ID_BYTES);
  crypto.getRandomValues(raw);
  return `${CHANNEL_ID_PREFIX}${toBase64Url(raw)}`;
}

/**
 * Parse the stored `channels.permissions` JSON column into a `ChannelPermissions`
 * object, or `null` when absent/blank/malformed. Fails closed (treats a corrupt
 * value as "no overrides", so the channel inherits group permissions + tier).
 */
export function parseChannelPermissions(raw: string | null): ChannelPermissions | null {
  if (raw == null || raw === "") return null;
  try {
    return JSON.parse(raw) as ChannelPermissions;
  } catch {
    return null;
  }
}

/**
 * Where a `call` channel's derived `call` summary comes from (§9.6): the call
 * registry (`provider/calls.ts`). Without one every call channel is inactive.
 */
export interface CallSummarySource {
  summary(channelId: string): CallSummary;
}

/** Map a stored row to the canonical, schema-valid `Channel` (§5.2). */
export function rowToChannel(row: ChannelRow, calls?: CallSummarySource): Channel {
  const tags = JSON.parse(row.tags) as string[];
  const metadata = JSON.parse(row.metadata) as MetadataList;
  const permissions = parseChannelPermissions(row.permissions);
  return ChannelSchema.parse({
    id: row.id,
    groupId: row.groupId,
    ...(row.name != null ? { name: row.name } : {}),
    type: row.type as ChannelType,
    tier: row.tier,
    ...(row.topic != null ? { topic: row.topic } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(permissions ? { permissions } : {}),
    ...(row.type === "call" && row.callLimit != null ? { callLimit: row.callLimit } : {}),
    // A call channel carries its derived, read-time call summary (§5.2, §9.6),
    // projected from the call registry. With calls off the registry is empty,
    // so every call channel (one stored while they were on) reads inactive.
    ...(row.type === "call" ? { call: calls ? calls.summary(row.id) : INACTIVE_CALL_SUMMARY } : {}),
    createdAt: rfc3339Timestamp(new Date(row.createdAt)),
    updatedAt: rfc3339Timestamp(new Date(row.updatedAt)),
    metadata,
  });
}

/** The raw stored row for `channelId`, or `null` if there is none. */
export function getChannelRow(db: Db, channelId: string): ChannelRow | null {
  return (
    db.drizzle.select().from(channels).where(eq(channels.id, channelId)).limit(1).all()[0] ?? null
  );
}

/** All raw channel rows of `groupId` (unfiltered by visibility). */
export function listChannelRows(db: Db, groupId: string): ChannelRow[] {
  return db.drizzle.select().from(channels).where(eq(channels.groupId, groupId)).all();
}

/**
 * Whether a channel of `tier` in group `groupId` is visible to `actor`
 * (`handle@domain`, or `null`/`undefined` for an anonymous caller), on tier +
 * membership grounds alone — this does NOT consider a per-channel `view`
 * override (§5.2.1); use {@link canViewChannel} for the real read decision.
 *
 * **Effective read access is the more restrictive of the group and the
 * channel** (§11; the spec is silent on how the two combine today — see the
 * Forumall/OFSCP spec-reconciliation report #24 and its proposed Spec PR 7,
 * "a channel tier can restrict access within its group but MUST NOT widen
 * it"). Concretely: a `public`/`discoverable` **channel** is visible to anyone
 * only when its **group** is *also* tier-readable to them; a `private`/`group`
 * channel is visible only to an authenticated member of the group either way.
 * A group's own visibility is this same rule applied to itself (`tierReadableBy`
 * with the group's own id/tier).
 *
 * Exported so messaging/subscription cards reuse one decision.
 */
export function channelVisibleTo(
  db: Db,
  groupId: string,
  tier: string,
  actor: string | null | undefined,
): boolean {
  const group = getGroupRow(db, groupId);
  if (!group) return false;
  if (!tierReadableBy(db, groupId, group.tier, actor)) return false;
  return tierReadableBy(db, groupId, tier, actor);
}

/**
 * Channel-row–aware read gate (§5.2.1): the single decision for "may `actor`
 * read this channel?", honoring an optional per-channel `view` permission.
 *
 *  - When the channel defines a `view` override, only a **member** whose role
 *    is listed in it (exact membership; the owner always passes) may read. A
 *    member passes both tier conditions of §11.3, so this is §11.3's condition
 *    3 (e.g. restricting a channel inside a `public` group to admins).
 *  - Otherwise it falls back to {@link channelVisibleTo} (tier + membership,
 *    already the more-restrictive-of-group-and-channel rule above).
 *
 * Use this (not the bare tier check) wherever channel read access is gated.
 * A request that names a channel resolves it with {@link getReadableChannel},
 * which folds this decision into the lookup.
 */
export function canViewChannel(
  db: Db,
  channel: ChannelRow,
  actor: string | null | undefined,
): boolean {
  return canViewChannelWith(
    channel,
    getGroupRow(db, channel.groupId)?.tier ?? null,
    actor,
    (groupId, member) => getMembership(db, groupId, member)?.role ?? null,
  );
}

/**
 * The channel `channelId` — in `groupId`, when given — if it exists **and**
 * `actor` may read it ({@link canViewChannel}, §11.3); otherwise `null`.
 *
 * §11.3 "Hidden channels answer as missing": every request naming a channel the
 * caller cannot read (other than the channel-join alias) must be answered
 * exactly as for a channel that does not exist. Returning the same `null` for
 * both is what makes that hold: callers cannot tell them apart, so they cannot
 * answer them differently. Permission checks (`403`) come only after this, for
 * an actor who can read the channel.
 */
export function getReadableChannel(
  db: Db,
  channelId: string,
  actor: string | null | undefined,
  groupId?: string,
): ChannelRow | null {
  const row = getChannelRow(db, channelId);
  if (!row) return null;
  if (groupId !== undefined && row.groupId !== groupId) return null;
  return canViewChannel(db, row, actor) ? row : null;
}

/**
 * {@link canViewChannel} with the group tier and membership lookup injected
 * (`groupTier` is `null` when the group no longer exists; `roleOf` returns the
 * actor's role in the group, or `null` if not a member). The single rule body,
 * so a hot path (the WS delivery-time gate) can supply faster lookups without
 * re-deriving the decision.
 */
export function canViewChannelWith(
  channel: ChannelRow,
  groupTier: string | null,
  actor: string | null | undefined,
  roleOf: (groupId: string, actor: string) => string | null,
): boolean {
  const perms = parseChannelPermissions(channel.permissions);
  const viewRoles = perms?.view;
  if (viewRoles && viewRoles.length > 0) {
    if (actor == null) return false;
    const role = roleOf(channel.groupId, actor);
    return role != null && roleListed(role, viewRoles);
  }
  // Tier rule, as in {@link channelVisibleTo}: effective read access is the
  // more restrictive of the group's tier and the channel's (#24).
  if (groupTier == null) return false;
  const member = () => actor != null && roleOf(channel.groupId, actor) != null;
  if (!isPublicTier(groupTier) && !member()) return false;
  return isPublicTier(channel.tier) || member();
}

/**
 * Create a channel in `groupId`, applying the §5.5 defaults for any omitted
 * field. `type` is REQUIRED in the request and fixed here. Returns the canonical
 * `Channel`. Authorization (group `manage`) is the caller's responsibility.
 *
 * Refusing a `call` channel when the provider hosts no calls is the route's
 * (§9.1); this function stores one either way. A `call` channel's `callLimit`
 * (a MAY, §9.6) is kept in `call_limit`. The request schema refuses one on a
 * `text` channel, or one that is not a positive integer (§5.5).
 */
export function createChannel(
  db: Db,
  groupId: string,
  req: ChannelCreateRequest,
  calls?: CallSummarySource,
): Channel {
  const now = Date.now();
  const row: ChannelRow = {
    id: mintChannelId(),
    groupId,
    name: req.name ?? null,
    type: req.type,
    tier: req.tier ?? DEFAULT_TIER,
    topic: req.topic ?? null,
    tags: JSON.stringify(req.tags ?? []),
    permissions: req.permissions ? JSON.stringify(req.permissions) : null,
    callLimit: req.type === "call" ? (req.callLimit ?? null) : null,
    metadata: JSON.stringify(req.metadata ?? []),
    createdAt: now,
    updatedAt: now,
  };
  db.drizzle.insert(channels).values(row).run();
  return rowToChannel(row, calls);
}

/**
 * Apply a partial update to `channelId` (name/tier/topic/tags/metadata), bumping
 * `updated_at`. `type` is immutable and is never written here. Returns the
 * updated canonical `Channel`, or `null` if the channel does not exist.
 * Authorization is the caller's responsibility (`canActor("manage", …)`), and so
 * is refusing a `callLimit` for a `text` channel (§5.5); a `call` channel's
 * `callLimit` is replaced, and `null` clears it.
 */
export function updateChannel(
  db: Db,
  channelId: string,
  req: ChannelUpdateRequest,
  calls?: CallSummarySource,
): Channel | null {
  const existing = getChannelRow(db, channelId);
  if (!existing) return null;

  const patch: Partial<ChannelRow> = { updatedAt: Date.now() };
  if (req.name !== undefined) patch.name = req.name;
  if (req.tier !== undefined) patch.tier = req.tier;
  if (req.topic !== undefined) patch.topic = req.topic;
  if (req.tags !== undefined) patch.tags = JSON.stringify(req.tags);
  // An empty object `{}` clears all overrides (channel reverts to group/tier
  // inheritance); a populated object replaces them.
  if (req.permissions !== undefined) {
    patch.permissions =
      Object.keys(req.permissions).length === 0 ? null : JSON.stringify(req.permissions);
  }
  if (req.metadata !== undefined) patch.metadata = JSON.stringify(req.metadata);
  if (req.callLimit !== undefined && existing.type === "call") patch.callLimit = req.callLimit;

  db.drizzle.update(channels).set(patch).where(eq(channels.id, channelId)).run();
  return rowToChannel(getChannelRow(db, channelId) as ChannelRow, calls);
}

/**
 * Delete `channelId`. Returns true if a channel was deleted, false if it did not
 * exist. Authorization is the caller's responsibility.
 */
export function deleteChannel(db: Db, channelId: string): boolean {
  const existing = getChannelRow(db, channelId);
  if (!existing) return false;
  db.sqlite.transaction(() => {
    db.drizzle.delete(reactions).where(eq(reactions.channelId, channelId)).run();
    deleteChannelEvents(db, channelId);
    db.drizzle.delete(messages).where(eq(messages.channelId, channelId)).run();
    db.drizzle.delete(channels).where(eq(channels.id, channelId)).run();
  })();
  return true;
}
