/**
 * The signed-in user's group list at their home provider (spec §5.7 "My
 * groups"): the groups the provider hosts, plus the pointers to groups on other
 * providers that any of the user's devices recorded.
 */
import {
  type Group,
  type GroupObjectRef,
  type GroupPointer,
  type GroupPointersResponse,
  apiPath,
  parseGroupObjectUri,
} from "@forumall/shared";
import { domainOf } from "./federation.ts";
import { type OfscpClient, OfscpHttpError, type RequestOptions } from "./ofscp-client.ts";
import { RemovalsUnderWay } from "./pointer-removals.ts";
import { type Standing, isProviderNotFound, readRemoteGroup } from "./remote-membership.ts";

/** How long a remote provider may take to answer about one group. */
export const REMOTE_GROUP_TIMEOUT_MS = 8_000;

/** A request client signed as the home identity, for the provider `host`. */
export type ClientForHost = (host: string) => Promise<OfscpClient>;

/** Told of this client's own pointer removals, whose `groups.updated` is no news. */
export interface OwnRemovals {
  /** The removal of `uri` is about to be asked for. */
  expect(uri: string): void;
  /** It may not have happened, so its event is news again. */
  forget(uri: string): void;
}

/** What is known of changes to the list made elsewhere. */
export interface ListChanges {
  /** Grows with every change told of, and with every (re)connect, which may hide some. */
  count(): number;
  /**
   * Count a change this client made itself and refreshes the list for (a join:
   * a no-op pointer `PUT` emits no `groups.updated`, §5.7), so that a check of
   * a departure under way is abandoned.
   */
  add(): void;
}

/** Everything the list is read and changed with, all of one signed-in identity. */
export interface GroupListSession {
  /** The client for the home provider. */
  readonly home: OfscpClient;
  /** Clients for the other providers, signing as `home`'s actor. */
  readonly clientFor: ClientForHost;
  readonly ownRemovals: OwnRemovals;
  /** This client's pointer `DELETE`s under way, which a `PUT` of the pointer waits for. */
  readonly removals: RemovalsUnderWay;
  readonly changes: ListChanges;
  /** Aborted once the sign-in is over: asking looks whether another tab ended it. */
  readonly signal: () => AbortSignal;
}

/** A group in the list, and when its entry last changed. */
export interface GroupListRef extends GroupObjectRef {
  readonly updatedAt: string;
}

/** The list split by where each group lives. */
export interface GroupListRefs {
  readonly home: GroupListRef[];
  readonly remote: GroupListRef[];
}

/** A group on another provider; `group` is `null` while it can't be read there. */
export interface RemoteGroup {
  readonly ref: GroupListRef;
  readonly group: Group | null;
  /** As last read; a `gone` group is not shown unless a second look finds otherwise. */
  readonly standing: Standing;
}

/** Split list entries into the groups `homeHost` hosts and the remote ones. */
export function splitGroupList(entries: readonly GroupPointer[], homeHost: string): GroupListRefs {
  const refs = entries.flatMap((entry) => {
    const ref = parseGroupObjectUri(entry.group);
    return ref ? [{ ...ref, updatedAt: entry.updatedAt }] : [];
  });
  return {
    home: refs.filter((ref) => ref.authority === homeHost),
    remote: refs.filter((ref) => ref.authority !== homeHost),
  };
}

/** Read the group list of `home`'s signed-in user, never from the browser's cache. */
export async function fetchGroupList(
  home: OfscpClient,
  opts?: RequestOptions,
): Promise<GroupListRefs> {
  if (!home.actor) throw new Error("not authenticated");
  const res = await home.get<GroupPointersResponse>("/api/me/groups", {
    ...opts,
    cache: "no-store",
  });
  return splitGroupList(res.data.groups, domainOf(home.actor));
}

/** The key of the pointer to `uri` in the signed-in user's list, for {@link RemovalsUnderWay}. */
export function pointerKey({ home }: GroupListSession, uri: string): string {
  if (!home.actor) throw new Error("not authenticated");
  return RemovalsUnderWay.key(home.actor, uri);
}

/**
 * Remove the pointer to a remote group from the user's list. The `DELETE` is
 * counted as under way from this call on, synchronously, until it is answered.
 */
export async function forgetGroup(
  session: GroupListSession,
  ref: GroupObjectRef,
  opts?: RequestOptions,
): Promise<void> {
  const { home, ownRemovals, removals } = session;
  const key = pointerKey(session, ref.uri);
  ownRemovals.expect(ref.uri);
  try {
    await removals.run(key, () => home.delete(apiPath`/api/me/groups/${ref.uri}`, opts));
  } catch (err) {
    ownRemovals.forget(ref.uri);
    throw err;
  }
}

/**
 * Read every remote group from its own provider, each within `timeoutMs`. A group
 * that can't be read stays in the list. Nothing is removed: what looks like a group
 * the user has left is for `DepartureChecks` (`departures.ts`) to settle. Throws
 * when the session ended meanwhile.
 */
export async function fetchRemoteGroups(
  session: GroupListSession,
  timeoutMs = REMOTE_GROUP_TIMEOUT_MS,
): Promise<RemoteGroup[]> {
  const { remote } = await fetchGroupList(session.home, { signal: session.signal() });
  const groups = await Promise.all(
    remote.map(async (ref) => {
      const client = await session.clientFor(ref.authority);
      const opts = { timeoutMs, signal: session.signal() };
      return { ref, ...(await readRemoteGroup(client, ref.groupId, opts)) };
    }),
  );
  // What was read while signing out is neither an answer nor the next user's.
  session.signal().throwIfAborted();
  return groups;
}

/** Leave at the group's provider; resolves once the user is not a member there. */
async function leaveAtProvider(
  client: OfscpClient,
  ref: GroupObjectRef,
  timeoutMs: number,
): Promise<void> {
  try {
    await client.post(apiPath`/api/groups/${ref.groupId}/leave`, {}, { timeoutMs });
  } catch (err) {
    // The provider's 404: not a member (any more), so only the pointer is left.
    if (!isProviderNotFound(err)) throw err;
  }
}

/**
 * Leave a remote group at its provider, then remove its pointer at home (§5.7).
 * Each request is bounded by `timeoutMs`: a rejoin in this tab waits for the
 * pointer's `DELETE` (`recordGroupPointer`), so an unanswered one must not hold it
 * up for as long as the browser would wait. A `DELETE` that runs out of time is an
 * unknown outcome, failed like any other (`TimeoutError`).
 */
export async function leaveRemoteGroup(
  session: GroupListSession,
  ref: GroupObjectRef,
  timeoutMs = REMOTE_GROUP_TIMEOUT_MS,
): Promise<void> {
  await leaveAtProvider(await session.clientFor(ref.authority), ref, timeoutMs);
  await forgetGroup(session, ref, { timeoutMs });
}

/** Answers that ask for another try later (`401`: a skewed clock, most likely). */
const TRY_AGAIN = new Set([401, 408, 425, 429, 503]);

/**
 * Whether a group that could not be left may be taken off the list instead
 * ({@link removeRemoteGroup}). Not after a `409`: its provider answered that the
 * user is the owner, who must hand the group over first. Nor when another try may
 * well succeed: the user would stay a member, without a way back to the group.
 */
export function offersListRemoval(err: unknown): boolean {
  return !(err instanceof OfscpHttpError && (err.status === 409 || TRY_AGAIN.has(err.status)));
}

/**
 * Take a group that could not be left off the list. Leaving is tried once more; if
 * that still fails (other than as {@link offersListRemoval} excludes), the pointer
 * is removed only if `accept`, told to the user then, says so: they may still be a
 * member. Returns whether the pointer was removed. Each request is bounded by
 * `timeoutMs`, as in {@link leaveRemoteGroup}.
 */
export async function removeRemoteGroup(
  session: GroupListSession,
  ref: GroupObjectRef,
  accept: () => boolean,
  timeoutMs = REMOTE_GROUP_TIMEOUT_MS,
): Promise<boolean> {
  try {
    await leaveAtProvider(await session.clientFor(ref.authority), ref, timeoutMs);
  } catch (err) {
    if (!offersListRemoval(err)) throw err;
    if (!accept()) return false;
  }
  await forgetGroup(session, ref, { timeoutMs });
  return true;
}
