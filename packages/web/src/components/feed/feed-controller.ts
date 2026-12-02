import { clientForHost } from "../../lib/federation.ts";
import { fetchFollows } from "../../lib/feed-api.ts";
import { fetchChannel, fetchGroup } from "../../lib/groups-api.ts";
import { keyStore } from "../../lib/key-store.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
/**
 * Home-feed controller (P8, spec §7.6) — composes the "follows" timeline
 * CLIENT-SIDE from the follow pointers. The server stores no feed; this is where
 * the read + subscribe + merge + prune happens.
 *
 * `startFeed()` (driven from {@link HomeFeed}'s `onMount`):
 *   1. reads the follow list over REST (`GET /api/me/follows`),
 *   2. for EACH followed channel, opens it via the shared {@link openChannel}
 *      (chat-controller) — which loads recent history over REST AND subscribes for
 *      live updates over the channel's source WS, folding every `message.created /
 *      updated / deleted` into the shared chat store under the channel's feed key,
 *   3. the merged, time-ordered, de-duped timeline is then a pure derivation over
 *      that store (`stores/feed.ts#mergedTimeline`) — so live events, in-place
 *      edits and tombstones on any followed channel update Home automatically,
 *   4. if a channel's reads start failing / access is lost, the stale pointer is
 *      PRUNED from the feed (it drops out of the timeline; the follow row remains
 *      on the server until the user unfollows).
 *
 * ## Sources: local now, per-host registry for federation later
 * Each followed channel is read+subscribed against ITS source provider's WS. The
 * home provider's channels use the live session WS; a foreign (remote) channel —
 * not produced in this local run, but supported for a future federation run —
 * gets its own authenticated WS via the {@link OfscpWsRegistry}, keyed by host.
 * Channels open independently, and `startFeed()` resolves once the list is read:
 * a provider that never answers holds up nothing but its own channels.
 */
import { OfscpWsRegistry } from "../../lib/ofscp-ws.ts";
import type { OfscpWsClient } from "../../lib/ofscp-ws.ts";
import { baseUrlForHost } from "../../lib/provider.ts";
import { upsertChannel } from "../../stores/chat.ts";
import {
  type FollowedChannel,
  pruneFollow,
  setFollowMeta,
  setFollowSource,
  setFollows,
} from "../../stores/feed.ts";
import { openChannel } from "../chat/chat-controller.ts";
import { feedSources } from "./feed-sources.ts";

/** Per-host WS registry for foreign sources (federation-ready). */
const registry = new OfscpWsRegistry();

/** A running feed: the open per-channel handles + a teardown. */
export interface FeedHandle {
  /** Re-read the follow list and reconcile open channels (after a follow toggle). */
  refresh(): Promise<void>;
  /** Tear down every open channel + close any foreign-source WS. */
  close(): void;
}

interface FeedDeps {
  client: OfscpClient;
  /** The live home-provider WS (session WS) for local-channel sources. */
  homeWs: OfscpWsClient;
  /** The home provider host (signing authority) — local channels live here. */
  homeHost: string;
  /** The authenticated actor (for foreign-source WS auth). */
  actor: string;
  /** The active device key id (for foreign-source WS auth). */
  keyId: string;
  /**
   * The feed's lifetime (Home's, on its page): aborting it closes the feed, the
   * same as the handle's `close()`, and works before `startFeed` has resolved.
   * Nothing is read, opened or written for it after that.
   */
  signal: AbortSignal;
}

/** One followed channel being opened, or open. */
interface OpenFollow {
  /** Ends it, whether it is still opening or already open. */
  lifetime: AbortController;
  /** The listed sources it was opened from. */
  sources: FollowedChannel[];
  /** The listed ref it is read from, once open. */
  ref?: string;
}

/**
 * Start composing the home feed. Reads the follow list and starts opening each
 * followed channel, without waiting for their providers; returns a handle to
 * refresh (on a follow change) and tear down.
 */
export async function startFeed(deps: FeedDeps): Promise<FeedHandle> {
  const open = new Map<string, OpenFollow>();

  /** Resolve the WS client for a source host (session WS for home; registry else). */
  async function wsForHost(host: string, signal: AbortSignal): Promise<OfscpWsClient> {
    if (host === deps.homeHost) return deps.homeWs;
    // Foreign source (federation): an authenticated per-host client signed by the
    // home key (the peer resolves it via §8.5 step 3 / §4.6).
    const privateKey = await keyStore.getKey(deps.keyId);
    if (!privateKey) throw new Error("device private key missing");
    // Closed meanwhile: a registry client made now would outlive `closeAll()`.
    signal.throwIfAborted();
    const base = baseUrlForHost(host);
    const ws = registry.get({
      host,
      actor: deps.actor,
      keyId: deps.keyId,
      privateKey,
      url: `${base.replace(/^http/, "ws")}/api/ws`,
    });
    if (ws.state === "idle" || ws.state === "closed") {
      await ws.connect().catch(() => undefined);
    }
    return ws;
  }

  /**
   * Resolve the signing client for a source host's REST reads (history/metadata).
   * Home → the session client; a peer → a per-host client signed by the home key,
   * with `authority = host` (the peer resolves the key via §4.6).
   */
  async function clientForSource(host: string): Promise<OfscpClient> {
    if (host === deps.homeHost) return deps.client;
    const privateKey = await keyStore.getKey(deps.keyId);
    if (!privateKey) throw new Error("device private key missing");
    return clientForHost(host, { actor: deps.actor, keyId: deps.keyId, privateKey });
  }

  /**
   * Open one channel from one source: history + live subscribe. `false` when it
   * cannot be read there, or was ended first.
   */
  async function openSource(f: FollowedChannel, entry: OpenFollow): Promise<boolean> {
    // A bare/local channel ref needs its owning group id to read history. The
    // follow pointer SHOULD carry it; if missing we cannot read it.
    const groupId = f.groupId;
    if (!groupId) return false;
    const { signal } = entry.lifetime;
    try {
      const ws = await wsForHost(f.host, signal);
      const client = await clientForSource(f.host);
      await openChannel({
        client,
        ws,
        groupId,
        channelId: f.channelId,
        storeKey: f.key,
        signal,
      });
      signal.throwIfAborted();
      entry.ref = f.ref;
      setFollowSource(f);
      // Resolve display metadata (channel + group names) for the feed item header,
      // read from the SOURCE provider (home or peer).
      void hydrateMeta(client, f, signal);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Open the followed channel `key` from the first of its listed sources that can
   * be read, one at a time (they share the channel's subscription and store key).
   * Only when none can is the stale pointer dropped from the feed (§7.6).
   */
  async function openOne(key: string, sources: FollowedChannel[]): Promise<void> {
    const entry: OpenFollow = { lifetime: new AbortController(), sources };
    open.set(key, entry);
    for (const f of sources) {
      const opened = await openSource(f, entry);
      if (opened || entry.lifetime.signal.aborted) return;
    }
    open.delete(key);
    pruneFollow(key);
  }

  /** Read the follow list and open every channel, closing ones no longer followed. */
  async function load(): Promise<void> {
    const follows = await fetchFollows(deps.client);
    // Closed meanwhile (Home left, signed out): the answer is nobody's now.
    if (deps.signal.aborted) return;
    const sources = feedSources(follows, deps.homeHost);

    // End channels no longer listed under the ref they are read from. One still
    // opening goes on only while its sources are unchanged.
    for (const [key, entry] of open) {
      const listed = sources.get(key) ?? [];
      const keep =
        entry.ref !== undefined
          ? listed.some((f) => f.ref === entry.ref)
          : sameSources(listed, entry.sources);
      if (!keep) {
        entry.lifetime.abort();
        open.delete(key);
      }
    }
    // An open channel stays shown as the source it is read from.
    setFollows(
      [...sources].flatMap(
        ([key, list]) => list.find((f) => f.ref === open.get(key)?.ref) ?? list[0] ?? [],
      ),
    );
    // Start opening any new ones, waiting for none: one provider that does not
    // answer must not hold up the rest, nor the handle that closes the feed.
    for (const [key, list] of sources) {
      if (!open.has(key)) void openOne(key, list);
    }
  }

  function close(): void {
    for (const entry of open.values()) entry.lifetime.abort();
    open.clear();
    registry.closeAll();
  }
  deps.signal.addEventListener("abort", close, { once: true });

  await load();

  return { refresh: load, close };
}

/** Whether two source lists name the same refs and groups, in the same order. */
function sameSources(a: FollowedChannel[], b: FollowedChannel[]): boolean {
  return (
    a.length === b.length && a.every((f, i) => f.ref === b[i]?.ref && f.groupId === b[i]?.groupId)
  );
}

/**
 * Resolve a followed channel's display metadata (channel name + group name) for
 * the feed item header. Best-effort: failures leave the ids showing. Nothing is
 * written once the channel's `lifetime` has ended.
 */
async function hydrateMeta(
  client: OfscpClient,
  f: FollowedChannel,
  lifetime: AbortSignal,
): Promise<void> {
  if (!f.groupId) return;
  try {
    const [channel, group] = await Promise.all([
      fetchChannel(client, f.groupId, f.channelId).catch(() => null),
      fetchGroup(client, f.groupId).catch(() => null),
    ]);
    if (lifetime.aborted) return;
    if (channel) {
      upsertChannel({
        id: f.key,
        groupId: f.groupId,
        ...(channel.name ? { name: channel.name } : {}),
        type: channel.type,
        tier: channel.tier,
      });
    }
    setFollowMeta(f.key, {
      ...(channel?.name ? { name: channel.name } : {}),
      ...(group?.name ? { groupName: group.name } : {}),
    });
  } catch {
    /* best-effort metadata; the feed still renders with ids */
  }
}
