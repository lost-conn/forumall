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
import type { OfscpClient } from "./ofscp-client.ts";

/** A request client signed as the home identity, for the provider `host`. */
export type ClientForHost = (host: string) => Promise<OfscpClient>;

/** The list split by where each group lives. */
export interface GroupListRefs {
  readonly home: GroupObjectRef[];
  readonly remote: GroupObjectRef[];
}

/** A group on another provider; `group` is `null` while its provider can't be read. */
export interface RemoteGroup {
  readonly ref: GroupObjectRef;
  readonly group: Group | null;
}

/** Split list entries into the groups `homeHost` hosts and the remote ones. */
export function splitGroupList(entries: readonly GroupPointer[], homeHost: string): GroupListRefs {
  const refs = entries.flatMap((entry) => parseGroupObjectUri(entry.group) ?? []);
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
export async function forgetGroup(home: OfscpClient, ref: GroupObjectRef): Promise<void> {
  await home.delete(`/api/me/groups/${encodeURIComponent(ref.uri)}`);
}

function statusOf(err: unknown): number | null {
  if (typeof err !== "object" || err === null || !("status" in err)) return null;
  return typeof err.status === "number" ? err.status : null;
}

/**
 * Read every remote group from its own provider. A `403` or `404` means the user
 * is no longer in the group, so its pointer is removed (§5.7); any other failure
 * says nothing about the membership and keeps the entry.
 */
export async function fetchRemoteGroups(
  home: OfscpClient,
  clientFor: ClientForHost,
): Promise<RemoteGroup[]> {
  const { remote } = await fetchGroupList(home);
  const read = await Promise.all(
    remote.map(async (ref): Promise<RemoteGroup[]> => {
      try {
        const client = await clientFor(ref.authority);
        const res = await client.get<Group>(`/api/groups/${ref.groupId}`);
        return [{ ref, group: res.data }];
      } catch (err) {
        const status = statusOf(err);
        if (status !== 403 && status !== 404) return [{ ref, group: null }];
        // Best effort: a failed removal is retried on the next read.
        await forgetGroup(home, ref).catch(() => undefined);
        return [];
      }
    }),
  );
  return read.flat();
}

/** Leave a remote group at its provider, then remove its pointer at home (§5.7). */
export async function leaveRemoteGroup(
  home: OfscpClient,
  clientFor: ClientForHost,
  ref: GroupObjectRef,
): Promise<void> {
  const client = await clientFor(ref.authority);
  try {
    await client.post(`/api/groups/${ref.groupId}/leave`, {});
  } catch (err) {
    // 404: not a member (any more), so only the pointer is left to remove.
    if (statusOf(err) !== 404) throw err;
  }
  await forgetGroup(home, ref);
}
