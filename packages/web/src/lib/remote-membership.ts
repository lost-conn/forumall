/**
 * What a group's own provider says about the user's membership (spec §5.7 "My
 * groups"). Only these answers show that it ended: to `GET /api/groups/{groupId}`,
 * a genuine `404` (problem `not_found`), or a `403` `forbidden` from a provider
 * known to send `federation_denied` (`lib/federation-denied.ts`); and a complete,
 * well-formed member list that does not name the user. Any other `403` (it is, or
 * may be, a federation denial: `federation_denied`, no `errorCode`, another code,
 * or `forbidden` from a provider not known to send `federation_denied`), any other
 * `404`, an unreachable or slow provider, or an answer that is not OFSCP says
 * nothing: a pointer deleted by
 * mistake is lost on every device and can't be rebuilt. Every request bypasses the
 * browser's cache: a stored answer says nothing about now, and a provider may let
 * its answers be stored (§5.5 asks only for `private` or `no-store`).
 */
import { type Group, GroupSchema, MemberSchema, apiPath, canonicalActor } from "@forumall/shared";
import { sendsFederationDenied } from "./federation-denied.ts";
import { type OfscpClient, OfscpHttpError, type RequestOptions } from "./ofscp-client.ts";
import { pagesOf, readPage } from "./paged-list.ts";

/**
 * What reading a group says about the user's membership: `gone` on a removal
 * answer ({@link isRemovalAnswer}), `unlisted` when the group was read without `membership` (only the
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
  return hasErrorCode(err.body, "not_found");
}

/** Whether a problem `body` carries the §7.3 `errorCode` `code`. */
function hasErrorCode(body: unknown, code: string): boolean {
  return (
    typeof body === "object" && body !== null && "errorCode" in body && body.errorCode === code
  );
}

/**
 * Whether `err`, the answer of the provider at `authority` to the user's signed
 * `GET /api/groups/{groupId}`, says the user is no longer a member (§5.7): its
 * own `404` `not_found`, or a `403` `forbidden` once it is known to send
 * `federation_denied`. The fallback to `status` (§2.6) never makes a `403` or
 * `404` without that code one.
 */
export function isRemovalAnswer(err: unknown, authority: string): boolean {
  if (isProviderNotFound(err)) return true;
  return (
    err instanceof OfscpHttpError &&
    err.status === 403 &&
    hasErrorCode(err.body, "forbidden") &&
    sendsFederationDenied(authority)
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
 * `signal` is asked for before each page, so that a session that ended reads no more.
 */
export async function isUnlisted(
  client: OfscpClient,
  group: Group,
  timeoutMs: number,
  signal: () => AbortSignal,
): Promise<boolean> {
  const actor = signerOf(client);
  const owner = canonicalActor(group.owner);
  const deadline = performance.now() + timeoutMs;
  const opts = (): RequestOptions => ({
    signal: signal(),
    timeoutMs: deadline - performance.now(), // refused once it is up
    cache: "no-store",
  });
  let ownerListed = false;
  try {
    for await (const page of pagesOf<unknown>(
      client,
      apiPath`/api/groups/${group.id}/members`,
      opts,
    )) {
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
    const { data } = await client.get(apiPath`/api/groups/${groupId}`, {
      ...opts,
      cache: "no-store",
    });
    const parsed = GroupSchema.safeParse(data);
    if (!parsed.success || parsed.data.id !== groupId) return { group: null, standing: "kept" };
    return { group: parsed.data, standing: parsed.data.membership ? "kept" : "unlisted" };
  } catch (err) {
    return { group: null, standing: isRemovalAnswer(err, client.host) ? "gone" : "kept" };
  }
}

/**
 * Whether the first page of a group's member list, where a member who just joined
 * is in a newest-first listing, can be read and does not name the user.
 */
async function firstPageLacks(
  client: OfscpClient,
  groupId: string,
  opts: RequestOptions,
): Promise<boolean> {
  try {
    const path = apiPath`/api/groups/${groupId}/members`;
    const { items } = await readPage<unknown>(client, path, null, { ...opts, cache: "no-store" });
    return !items.map(memberOf).includes(signerOf(client));
  } catch {
    return false;
  }
}

/**
 * The last look before a pointer is deleted: the group is gone, or (`unlisted`: its
 * whole member list lacked the user just now) the list's first page still lacks the
 * user and the group, asked last, is still read without `membership`. Anything else
 * keeps the pointer. `opts` is asked for before each request.
 */
export async function confirmDeparture(
  client: OfscpClient,
  groupId: string,
  unlisted: boolean,
  opts: () => RequestOptions,
): Promise<{ readonly group: Group | null; readonly departed: boolean }> {
  const lacking = unlisted && (await firstPageLacks(client, groupId, opts()));
  const { group, standing } = await readRemoteGroup(client, groupId, opts());
  return { group, departed: standing === "gone" || (standing === "unlisted" && lacking) };
}
