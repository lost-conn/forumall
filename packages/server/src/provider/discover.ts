/**
 * Discovery feed compilation (spec §11.2, OPTIONAL) — read-time only.
 *
 * The discovery feed is a paged list of **pointers** to `discoverable`-tier
 * channels; the provider MUST NOT store a feed (the real content is always read
 * live from the channel's home provider, §11.2). This module compiles a page of
 * pointers from LOCAL `discoverable`-tier channels at read time, ranked by
 * channel age and paged with the shared `keyset-page.ts` pager (§7.2, either
 * `direction`).
 *
 * ## What is surfaced (tier-respecting + admin-curated)
 * Only channels whose own `tier` is `discoverable` are surfaced (§11.1, §11.2):
 * `private`/`group`/`public` channels are never included. Additionally, the feed
 * is narrowed to an **admin-curated allowlist of GROUPS** (Forumall extension,
 * `provider/discover-features.ts`): a discoverable channel appears only when its
 * owning group has been explicitly featured by a provider admin. With no
 * featured groups the feed is empty (not an error). Each item is a pointer
 * `{ channel, groupId?, provider }` and MAY carry a non-authoritative `sample`
 * preview of the channel's most recent (non-tombstoned) message.
 *
 * §11.2 also requires recommendations to "respect each item's tier **and the
 * viewer's access**": a `discoverable`-tier channel can still carry a
 * per-channel `view` override (§5.2.1), or sit in a group whose own tier makes
 * it unreadable (§11, "more restrictive of group and channel", see
 * `channelVisibleTo`) — `GET /api/discover` is always anonymous, so every
 * candidate (and its `sample`) is gated through {@link canViewChannel} for a
 * `null` (anonymous) viewer, exactly like messaging/WS.
 *
 * ## Local-only, with a documented peer-aggregation hook
 * v0.1 compiles from local channels only. §11.2 also permits aggregating
 * `discoverable` channels from this provider's known peers (§8.6) by querying
 * their own `GET /api/discover` — that is an OPTIONAL refinement and is left as a
 * documented hook (see {@link compileDiscoverPage}); nothing about the local
 * compilation or the pointer shape changes when it is added.
 */
import {
  type Content,
  type DiscoverItem,
  type DiscoverResponse,
  DiscoverResponseSchema,
  rfc3339Timestamp,
} from "@forumall/shared";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { channels, messages } from "../db/schema.ts";
import { canViewChannel } from "./channels.ts";
import { listFeaturedGroupIds } from "./discover-features.ts";
import { type KeysetPageOptions, keysetPage, keysetQuery } from "./keyset-page.ts";

/** The tier eligible for the discovery feed (§11.1, §11.2). */
const DISCOVERABLE_TIER = "discoverable";

/** Options for {@link compileDiscoverPage}: the §7.2 paging, plus whether to sample. */
export interface DiscoverPageOptions extends KeysetPageOptions {
  /** Include a recent-message `sample` per item (non-authoritative). Default true. */
  readonly withSample?: boolean;
}

/** The most recent non-tombstoned message body in `channelId`, or `null`. */
function recentSample(db: Db, channelId: string): DiscoverItem["sample"] | null {
  const row =
    db.drizzle
      .select()
      .from(messages)
      .where(and(eq(messages.channelId, channelId), sql`${messages.deletedAt} IS NULL`))
      .orderBy(sql`${messages.seq} DESC`)
      .limit(1)
      .all()[0] ?? null;
  if (!row) return null;
  const content = JSON.parse(row.content) as Content;
  return {
    id: row.id,
    author: row.author,
    createdAt: rfc3339Timestamp(new Date(row.createdAt)),
    content,
  };
}

/**
 * Compile one page of the discovery feed (§11.2) from LOCAL `discoverable`-tier
 * channels. Returns the canonical, schema-valid `DiscoverResponse` (validated
 * against `DiscoverResponseSchema`). Nothing is stored — items are pointers
 * compiled here at read time.
 *
 * Pointers are `{ channel: <chn id>, groupId, provider: <this domain> }`. How
 * the feed is ranked is provider-defined (§11.2): Forumall ranks by channel age,
 * the keyset `(createdAt, id)`, so with §7.2 paging unchanged `backward` (the
 * default) lists the newest channel first and `forward` the oldest first.
 * `nextCursor` is present only when a further page exists in that direction;
 * `prevCursor` marks the page's first position, for walking the other way.
 *
 * ### Peer-aggregation hook (OPTIONAL, §11.2)
 * To also surface peers' `discoverable` channels, a provider MAY query each
 * known peer's (§8.6) own `GET /api/discover` and merge their items (already
 * carrying the peer's `provider`/`channel`) into this page before validation.
 * That is intentionally NOT done here in v0.1 (local-only); this is the single
 * place that change would live.
 */
export function compileDiscoverPage(
  db: Db,
  config: Config,
  opts: DiscoverPageOptions = {},
): DiscoverResponse {
  const withSample = opts.withSample ?? true;

  // Admin-curated allowlist: only channels whose owning group has been featured
  // by a provider admin are surfaced (intersected with the channel-level
  // `discoverable` tier filter below). With NO featured groups the feed is empty
  // — short-circuit to an empty page (not an error).
  const featuredGroupIds = listFeaturedGroupIds(db);
  if (featuredGroupIds.length === 0) {
    return DiscoverResponseSchema.parse({ items: [], page: {} });
  }

  const query = keysetQuery(channels.createdAt, channels.id, opts);
  const rows = db.drizzle
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.tier, DISCOVERABLE_TIER),
        inArray(channels.groupId, featuredGroupIds),
        query.where,
      ),
    )
    .orderBy(...query.orderBy)
    .limit(query.fetch)
    .all();
  const { rows: pageRows, page } = keysetPage(rows, query, (r) => ({ t: r.createdAt, id: r.id }));

  // §11.2: "MUST respect each item's tier and the viewer's access." The query
  // above already filters by tier=discoverable and the admin allowlist, but a
  // channel may additionally be `view`-restricted (§5.2.1) or sit in a group
  // whose own tier it cannot widen (§11). The feed is always anonymous, so gate
  // every candidate through the same canViewChannel(..., null) rule
  // messaging/WS subscribe already use. The cursors are keyed on the unfiltered
  // page (above), so paging position isn't disturbed by hidden items.
  const visibleRows = pageRows.filter((row) => canViewChannel(db, row, null));

  const items: DiscoverItem[] = visibleRows.map((row) => {
    const sample = withSample ? recentSample(db, row.id) : null;
    return {
      channel: row.id,
      groupId: row.groupId,
      provider: config.domain,
      ...(sample ? { sample } : {}),
    };
  });

  return DiscoverResponseSchema.parse({ items, page });
}
