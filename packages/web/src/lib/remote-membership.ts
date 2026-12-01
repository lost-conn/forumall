/**
 * What a group's own provider says about the user's membership (spec §5.7 "My
 * groups"). Only two answers show that it ended: a genuine `404` to `GET
 * /api/groups/{groupId}`, and a complete, well-formed member list that does not
 * name the user. A `403` (perhaps a federation denial), an unreachable or slow
 * provider, or an answer that is not OFSCP says nothing: a pointer deleted by
 * mistake is lost on every device and can't be rebuilt.
 */
import { type Group, GroupSchema, MemberSchema, canonicalActor } from "@forumall/shared";
import { type OfscpClient, OfscpHttpError, type RequestOptions } from "./ofscp-client.ts";
import { readAllPages } from "./paged-list.ts";

/** A remote group as read: its object when it could be, and whether the user has left it. */
export interface RemoteGroupRead {
  readonly group: Group | null;
  readonly departed: boolean;
}

/**
 * Whether `err` is an OFSCP provider's own `404` (RFC 7807 with the §7.3 code),
 * not one from a proxy, a parked domain or other software at that address.
 */
export function isProviderNotFound(err: unknown): boolean {
  if (!(err instanceof OfscpHttpError) || err.status !== 404) return false;
  const { body } = err;
  return (
    typeof body === "object" &&
    body !== null &&
    "errorCode" in body &&
    body.errorCode === "not_found"
  );
}

/**
 * Whether the group's member list names `actor`. Throws unless the list is
 * complete and well formed; one without anybody is not, since the owner is always
 * a member (§5.7).
 */
async function listedAsMember(
  client: OfscpClient,
  groupId: string,
  actor: string,
  opts: RequestOptions,
): Promise<boolean> {
  const items = await readAllPages<unknown>(client, `/api/groups/${groupId}/members`, opts);
  if (items.length === 0) throw new Error("the member list names nobody");
  const users = items.map((item) => {
    const user = canonicalActor(MemberSchema.parse(item).user);
    if (user === null) throw new Error("the member list names something that is not an actor");
    return user;
  });
  return users.includes(actor);
}

/**
 * Read a remote group with the user's `client` for its provider. The whole read,
 * member list included, ends after `timeoutMs`; being cut short is no evidence.
 */
export async function readRemoteGroup(
  client: OfscpClient,
  groupId: string,
  timeoutMs: number,
): Promise<RemoteGroupRead> {
  const actor = client.actor === undefined ? null : canonicalActor(client.actor);
  if (actor === null) throw new Error("not authenticated");
  const opts = { signal: AbortSignal.timeout(timeoutMs) };
  let group: Group;
  try {
    const { data } = await client.get(`/api/groups/${groupId}`, opts);
    const parsed = GroupSchema.safeParse(data);
    if (!parsed.success || parsed.data.id !== groupId) return { group: null, departed: false };
    group = parsed.data;
  } catch (err) {
    return { group: null, departed: isProviderNotFound(err) };
  }
  // A member's own answer carries `membership` (§5.5); only without it is the list read.
  if (group.membership) return { group, departed: false };
  try {
    return { group, departed: !(await listedAsMember(client, groupId, actor, opts)) };
  } catch {
    return { group, departed: false };
  }
}
