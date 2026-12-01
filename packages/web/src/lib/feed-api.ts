/**
 * Follows + discovery REST surface (P8 home feed / browse, spec §7.6 + §11.2).
 *
 * A follow is a **pointer**, not a compiled feed: the server stores only *which*
 * channels the caller follows. The home feed is composed CLIENT-SIDE by reading
 * each followed channel from its source (see `components/feed/feed-controller.ts`).
 * These wrappers are the thin REST layer:
 *
 *  - `GET /api/me/follows`         → the caller's follow pointers (§7.6),
 *  - `POST /api/me/follows`        → start following `{ channel }` (§7.6),
 *  - `DELETE /api/me/follows/{ref}`→ stop following (idempotent 204, §7.6),
 *  - `GET /api/discover`           → paged discoverable channel pointers (§11.2),
 *    which **404s** when the provider has the feature disabled — surfaced as a
 *    typed "not offered" result rather than thrown, so the UI can show a graceful
 *    state.
 *
 * Everything goes through the session's signing {@link OfscpClient} (follows are
 * signed; discover is a public read but still goes through the same client).
 */
import { canonicalAuthority } from "@forumall/shared";
import type { DiscoverItem, DiscoverResponse, Follow, FollowsResponse } from "@forumall/shared";
import type { OfscpClient } from "./ofscp-client.ts";

/** List the caller's follow pointers (§7.6). */
export async function fetchFollows(client: OfscpClient): Promise<Follow[]> {
  const res = await client.get<FollowsResponse>("/api/me/follows");
  return res.data.follows ?? [];
}

/**
 * Start following a channel (§7.6). `channel` is a channel ref (a bare `chn_…`
 * id for a local channel, or a URI). Idempotent server-side: an already-followed
 * channel returns 200, a new follow 201 — both yield the `Follow` pointer. No
 * `groupId` is sent: the provider ignores one and derives it from the channel.
 */
export async function addFollow(client: OfscpClient, channel: string): Promise<Follow> {
  const res = await client.post<Follow>("/api/me/follows", { channel });
  return res.data;
}

/**
 * Stop following a channel (§7.6). The server takes the channel ref as a single
 * path segment, so it is URL-encoded here (a bare `chn_…` id stays intact; a URI
 * is percent-encoded). Idempotent: always resolves (204 whether or not a row
 * existed).
 */
export async function removeFollow(client: OfscpClient, channelRef: string): Promise<void> {
  await client.delete(`/api/me/follows/${encodeURIComponent(channelRef)}`);
}

/** A discover-feed read result: the live feed, or a typed "feature off" signal. */
export type DiscoverResult =
  | { kind: "feed"; items: DiscoverItem[]; nextCursor: string | null }
  | { kind: "not-offered" };

/**
 * Read one page of the discovery feed (§11.2). When the provider has the feature
 * disabled the endpoint **404s** — caught here and returned as `not-offered` so
 * the UI shows a graceful "discovery not offered by this provider" state instead
 * of an error. `cursor` is the opaque `nextCursor` from a prior page.
 */
export async function fetchDiscover(
  client: OfscpClient,
  opts: { cursor?: string; limit?: number } = {},
): Promise<DiscoverResult> {
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.limit) params.set("limit", String(opts.limit));
  const qs = params.toString();
  try {
    const res = await client.get<DiscoverResponse>(`/api/discover${qs ? `?${qs}` : ""}`);
    return {
      kind: "feed",
      items: res.data.items ?? [],
      nextCursor: res.data.page?.nextCursor ?? null,
    };
  } catch (err) {
    // 404 → the provider does not offer a discovery feed (feature disabled).
    if (
      err &&
      typeof err === "object" &&
      "status" in err &&
      (err as { status: number }).status === 404
    ) {
      return { kind: "not-offered" };
    }
    throw err;
  }
}

/**
 * Resolve a channel ref to its local channel id, or `null` when it is a foreign
 * (remote) URI. Mirrors the server's §2.4 classification: a bare `chn_…` id, or a
 * URI whose host is `homeHost`, is local; a URI with a foreign host is remote.
 */
export function localChannelId(ref: string, homeHost: string): string | null {
  if (ref.startsWith("https://") || ref.startsWith("http://")) {
    try {
      const url = new URL(ref);
      if (canonicalAuthority(url.host) !== canonicalAuthority(homeHost)) return null; // remote
      const m = url.pathname.match(/\/channels\/([^/]+)\/?$/);
      return m ? decodeURIComponent(m[1] as string) : null;
    } catch {
      return null;
    }
  }
  return ref; // bare local id
}

/**
 * The bare channel id for any channel ref: the trailing `chn_…` segment of a
 * channel URI (local OR remote), or the ref itself for a bare id. This is the id
 * the SOURCE provider's WS uses for `channelId` in its events. It is unique
 * within that provider only (§2.2), so it never identifies a channel without
 * the host ({@link hostForRef}). Returns `null` for a URI that
 * isn't shaped like a channel URL.
 */
export function channelIdFromRef(ref: string): string | null {
  if (ref.startsWith("https://") || ref.startsWith("http://")) {
    try {
      const url = new URL(ref);
      const m = url.pathname.match(/\/channels\/([^/]+)\/?$/);
      return m ? decodeURIComponent(m[1] as string) : null;
    } catch {
      return null;
    }
  }
  return ref;
}

/**
 * The owning group id encoded in a channel URI
 * (`…/api/groups/{groupId}/channels/{channelId}`), or `null` when absent. Lets a
 * remote follow read history without the server echoing a separate `groupId`.
 */
export function groupIdFromChannelRef(ref: string): string | null {
  if (!(ref.startsWith("https://") || ref.startsWith("http://"))) return null;
  try {
    const url = new URL(ref);
    const m = url.pathname.match(/\/groups\/([^/]+)\/channels\//);
    return m ? decodeURIComponent(m[1] as string) : null;
  } catch {
    return null;
  }
}

/**
 * The local id of a group ref (§2.2): the ref itself for a bare id, or the
 * `{groupId}` of a group object URI (`https://{domain}/api/groups/{groupId}`);
 * `null` for a URI not shaped like one.
 */
export function localGroupId(ref: string): string | null {
  if (!(ref.startsWith("https://") || ref.startsWith("http://"))) return ref;
  try {
    const m = new URL(ref).pathname.match(/^\/api\/groups\/([^/]+)\/?$/);
    return m ? decodeURIComponent(m[1] as string) : null;
  } catch {
    return null;
  }
}

/**
 * The followed channel's group, as the local id its own provider uses in paths
 * (`…/groups/{groupId}/…`). The `Follow`'s `groupId` (§7.6) is a local id for a
 * channel on the follow's provider and the group's object URI for a remote one;
 * a follow without one falls back to the group a channel URI names.
 */
export function followGroupId(follow: Follow): string | null {
  if (follow.groupId !== undefined) return localGroupId(follow.groupId);
  return groupIdFromChannelRef(follow.channel);
}

/**
 * The provider host a channel ref lives on: the canonical URI authority for an
 * absolute ref, or `homeHost`, as given, for a bare local id and the home
 * provider's own URIs. Used to pick the WS source (the per-host
 * registry supports remote sources for a future federation run).
 */
export function hostForRef(ref: string, homeHost: string): string {
  if (ref.startsWith("https://") || ref.startsWith("http://")) {
    try {
      const host = canonicalAuthority(new URL(ref).host);
      return host === canonicalAuthority(homeHost) ? homeHost : host;
    } catch {
      return homeHost;
    }
  }
  return homeHost;
}
