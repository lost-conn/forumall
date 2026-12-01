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
import { pagesOf, readPage } from "./paged-list.ts";

/**
 * What reading a group says about the user's membership: `gone` on the provider's
 * own `404`, `unlisted` when the group was read without `membership` (only the
 * member list can tell, §5.5), `kept` for a member or an answer that says nothing.
 */
export type Standing = "kept" | "unlisted" | "gone";

/** A remote group as read: its object when it could be, and the user's standing in it. */
export interface RemoteGroupRead {
  readonly group: Group | null;
  readonly standing: Standing;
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

/** The canonical actor a member-list item names; throws when it is not a member. */
function memberOf(item: unknown): string {
  const user = canonicalActor(MemberSchema.parse(item).user);
  if (user === null) throw new Error("the member list names something that is not an actor");
  return user;
}

/** Who `client` signs as, canonical. */
function signerOf(client: OfscpClient): string {
  const actor = client.actor === undefined ? null : canonicalActor(client.actor);
  if (actor === null) throw new Error("not authenticated");
  return actor;
}

/**
 * Whether a complete, well-formed member list of `group` lacks the client's user.
 * The owner is always a member (§5.7), so a list without the owner is not complete.
 */
export async function isUnlisted(
  client: OfscpClient,
  group: Group,
  timeoutMs: number,
): Promise<boolean> {
  const actor = signerOf(client);
  const owner = canonicalActor(group.owner);
  const opts = { signal: AbortSignal.timeout(timeoutMs) };
  let ownerListed = false;
  try {
    for await (const page of pagesOf<unknown>(client, `/api/groups/${group.id}/members`, opts)) {
      for (const user of page.map(memberOf)) {
        if (user === actor) return false;
        if (user === owner) ownerListed = true;
      }
    }
  } catch {
    return false;
  }
  return ownerListed;
}

/** Read a remote group with the user's `client` for its provider. */
export async function readRemoteGroup(
  client: OfscpClient,
  groupId: string,
  opts: RequestOptions,
): Promise<RemoteGroupRead> {
  signerOf(client);
  try {
    const { data } = await client.get(`/api/groups/${groupId}`, opts);
    const parsed = GroupSchema.safeParse(data);
    if (!parsed.success || parsed.data.id !== groupId) return { group: null, standing: "kept" };
    return { group: parsed.data, standing: parsed.data.membership ? "kept" : "unlisted" };
  } catch (err) {
    return { group: null, standing: isProviderNotFound(err) ? "gone" : "kept" };
  }
}

/**
 * Whether the first page of a group's member list, where a member who just joined
 * is in a newest-first listing, can be read and does not name the user.
 */
async function firstPageLacks(
  client: OfscpClient,
  groupId: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const path = `/api/groups/${groupId}/members`;
    const { items } = await readPage<unknown>(client, path, null, { once: true, timeoutMs });
    return !items.map(memberOf).includes(signerOf(client));
  } catch {
    return false;
  }
}

/**
 * The last look before a pointer is deleted: the group is gone, or (`unlisted`: its
 * whole member list lacked the user just now) the list's first page still lacks the
 * user and the group, asked last, is still read without `membership`. Anything else
 * keeps the pointer. Nothing is retried.
 */
export async function confirmDeparture(
  client: OfscpClient,
  groupId: string,
  unlisted: boolean,
  timeoutMs: number,
): Promise<{ readonly group: Group | null; readonly departed: boolean }> {
  const lacking = unlisted && (await firstPageLacks(client, groupId, timeoutMs));
  const { group, standing } = await readRemoteGroup(client, groupId, { once: true, timeoutMs });
  return { group, departed: standing === "gone" || (standing === "unlisted" && lacking) };
}
