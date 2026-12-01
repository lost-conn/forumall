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
  parseGroupObjectUri,
} from "@forumall/shared";
import { domainOf } from "./federation.ts";
import { type OfscpClient, OfscpHttpError } from "./ofscp-client.ts";
import { type RemoteGroupRead, isProviderNotFound, readRemoteGroup } from "./remote-membership.ts";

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

/** Everything the list is read and changed with, all of one signed-in identity. */
export interface GroupListSession {
  /** The client for the home provider. */
  readonly home: OfscpClient;
  /** Clients for the other providers, signing as `home`'s actor. */
  readonly clientFor: ClientForHost;
  readonly ownRemovals: OwnRemovals;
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

/** Read the group list of `home`'s signed-in user. */
export async function fetchGroupList(home: OfscpClient): Promise<GroupListRefs> {
  if (!home.actor) throw new Error("not authenticated");
  const res = await home.get<GroupPointersResponse>("/api/me/groups");
  return splitGroupList(res.data.groups, domainOf(home.actor));
}

/** Remove the pointer to a remote group from the user's list. */
export async function forgetGroup(
  { home, ownRemovals }: GroupListSession,
  ref: GroupObjectRef,
): Promise<void> {
  ownRemovals.expect(ref.uri);
  try {
    await home.delete(`/api/me/groups/${encodeURIComponent(ref.uri)}`);
  } catch (err) {
    ownRemovals.forget(ref.uri);
    throw err;
  }
}

/** A list entry together with what its provider answered. */
type EntryRead = RemoteGroup & RemoteGroupRead;

/** Ask each group's own provider about it. */
function readEntries(
  session: GroupListSession,
  refs: readonly GroupListRef[],
  timeoutMs: number,
): Promise<EntryRead[]> {
  return Promise.all(
    refs.map(async (ref) => {
      const client = await session.clientFor(ref.authority);
      return { ref, ...(await readRemoteGroup(client, ref.groupId, timeoutMs)) };
    }),
  );
}

/**
 * Remove the pointers to groups the user was found to have left, and return the
 * ones that turn out to belong in the list. Another device may have rejoined
 * since, and the DELETE has no precondition: so the group's provider is asked once
 * more, and then the entry must be as it was when the list was first read.
 */
async function removeDeparted(
  session: GroupListSession,
  refs: readonly GroupListRef[],
  timeoutMs: number,
): Promise<EntryRead[]> {
  const reads = await readEntries(session, refs, timeoutMs);
  const { remote } = await fetchGroupList(session.home);
  const updatedAt = new Map(remote.map((ref) => [ref.uri, ref.updatedAt]));
  const gone: EntryRead[] = [];
  const kept: EntryRead[] = [];
  for (const read of reads) {
    const now = updatedAt.get(read.ref.uri);
    if (now === undefined) continue; // already removed elsewhere
    (read.departed && now === read.ref.updatedAt ? gone : kept).push(read);
  }
  // Best effort: a failed removal is retried on the next read.
  await Promise.allSettled(gone.map(({ ref }) => forgetGroup(session, ref)));
  return kept;
}

/**
 * Read every remote group from its own provider, each within `timeoutMs`, and
 * remove the pointers to those the user has left (§5.7; what counts as that is
 * {@link readRemoteGroup}'s to say). A group that can't be read stays in the list.
 */
export async function fetchRemoteGroups(
  session: GroupListSession,
  timeoutMs = REMOTE_GROUP_TIMEOUT_MS,
): Promise<RemoteGroup[]> {
  const { remote } = await fetchGroupList(session.home);
  const reads = await readEntries(session, remote, timeoutMs);
  const departed = reads.filter((read) => read.departed).map((read) => read.ref);
  const kept = departed.length > 0 ? await removeDeparted(session, departed, timeoutMs) : [];
  const still = new Map(kept.map((read) => [read.ref.uri, read]));
  return reads.flatMap((read) => {
    const shown = read.departed ? still.get(read.ref.uri) : read;
    return shown ? [{ ref: shown.ref, group: shown.group }] : [];
  });
}

/** Leave a remote group at its provider, then remove its pointer at home (§5.7). */
export async function leaveRemoteGroup(
  session: GroupListSession,
  ref: GroupObjectRef,
  timeoutMs = REMOTE_GROUP_TIMEOUT_MS,
): Promise<void> {
  const client = await session.clientFor(ref.authority);
  try {
    await client.post(`/api/groups/${ref.groupId}/leave`, {}, { timeoutMs });
  } catch (err) {
    // The provider's 404: not a member (any more), so only the pointer is left.
    if (!isProviderNotFound(err)) throw err;
  }
  await forgetGroup(session, ref);
}

/**
 * Whether a group that could not be left may be taken off the list instead
 * ({@link forgetGroup}, the user's own choice). Not after a `409`: its provider
 * answered that the user is the owner, who must hand the group over first.
 */
export function offersListRemoval(err: unknown): boolean {
  return !(err instanceof OfscpHttpError && err.status === 409);
}
