/**
 * Joining a group on another provider from one of its invite links (spec §5.6,
 * §5.7 "My groups", §8.2).
 *
 * The invite is the other provider's: its token means something only there, so
 * the user redeems it there, signing as their home actor for that provider's
 * authority (§4.4.2; the provider resolves the home key, §4.6). Their home
 * provider does not learn of the join (§5.7), so once it has succeeded — and
 * only then — the client records a membership pointer at home with `PUT
 * /api/me/groups/{groupRef}`, so that every device of the user finds the group.
 *
 * The two steps are kept apart: a join whose pointer could not be recorded is
 * still a join, and the pointer alone is tried again (the PUT is idempotent).
 * Redeeming again is safe too: an existing member gets `200` with their current
 * role and consumes no use of the invite (§5.6).
 *
 * A guest account is not federated (§4.8: it MUST NOT be used for cross-provider
 * requests), so a guest is refused before anything is sent to the other provider.
 */
import {
  type GroupObjectRef,
  apiPath,
  canonicalAuthority,
  groupObjectUri,
  isCanonicalAuthority,
  parseGroupObjectUri,
} from "@forumall/shared";
import { isFederationDenied } from "./federation-denied.ts";
import { type GroupListSession, pointerKey } from "./my-groups.ts";
import { OfscpHttpError } from "./ofscp-client.ts";

/** An invite of the provider at `host` (its canonical authority). */
export interface RemoteInvite {
  readonly host: string;
  /** The invite's opaque token (§5.6). */
  readonly token: string;
}

/**
 * The invite a route names, or `null`: only a canonical authority names a
 * provider here (§2.2), as in the paths this client builds.
 */
export function readRemoteInvite(
  host: string | undefined,
  token: string | undefined,
): RemoteInvite | null {
  if (!host || !token || !isCanonicalAuthority(host)) return null;
  return { host, token };
}

/**
 * The provider a user typed, as a canonical authority: a bare host, or the
 * authority of an address they pasted. `null` for anything else.
 */
export function homeAuthorityOf(typed: string): string | null {
  const text = typed.trim();
  if (text === "") return null;
  let authority = text;
  if (/^https?:\/\//i.test(text)) {
    if (!URL.canParse(text)) return null;
    authority = new URL(text).host;
  }
  const canonical = canonicalAuthority(authority);
  return isCanonicalAuthority(canonical) ? canonical : null;
}

/** A successful join at the group's provider. */
export interface RemoteJoin {
  /** The group, named as across providers (§2.2). */
  readonly ref: GroupObjectRef;
  /** The role the provider answered with, recorded as the pointer's hint (§5.7). */
  readonly role: string;
}

/** The signed-in account is a guest, which may not act on another provider (§4.8). */
export class GuestNotFederatedError extends Error {
  constructor() {
    super("Guest accounts can't join spaces on other providers. Claim your account first.");
    this.name = "GuestNotFederatedError";
  }
}

/** The provider's `200` to a redeem, as §5.6 shapes it, for the group it names. */
function readRedeemAnswer(host: string, body: unknown): RemoteJoin {
  const groupId = fieldOf(body, "groupId");
  const role = fieldOf(body, "role");
  const ref =
    typeof groupId === "string" ? parseGroupObjectUri(groupObjectUri(host, groupId)) : null;
  if (!ref || typeof role !== "string" || role === "") {
    throw new Error(`${host} answered the invite with something that is not a membership.`);
  }
  return { ref, role };
}

/**
 * Redeem `invite` at its provider as the session's home actor (§5.6 `redeem`,
 * §8.2). Nothing is sent there for a guest account (§4.8). Once the provider
 * has answered that the user is a member, the list is told of the change, so
 * that a check under way of whether the user left this group does not remove
 * its pointer on what it read before (`departures.ts`).
 */
export async function redeemRemoteInvite(
  session: GroupListSession,
  invite: RemoteInvite,
): Promise<RemoteJoin> {
  const signal = session.signal();
  const me = await session.home.get("/api/me", { signal });
  if (fieldOf(fieldOf(me.data, "profile"), "guest") === true) throw new GuestNotFederatedError();
  const client = await session.clientFor(invite.host);
  const res = await client.post(apiPath`/api/invites/${invite.token}/redeem`, {}, { signal });
  const join = readRedeemAnswer(invite.host, res.data);
  session.changes.add();
  // An answer that came after the sign-in ended is not the next account's.
  session.signal().throwIfAborted();
  return join;
}

/**
 * Record the pointer to a group just joined at the home provider (§5.7), with
 * the role the group's provider answered as its hint.
 *
 * A removal of this pointer by this client that is already under way (a
 * departure check that was past its last look when the join was told of, or a
 * Leave) is waited for first: sent after it, the `PUT` is the last word, and
 * the `groups.updated` it causes names the group, so it is never taken for the
 * removal's own (`stores/group-list.ts`).
 */
export async function recordGroupPointer(
  session: GroupListSession,
  join: RemoteJoin,
): Promise<void> {
  await session.removals.settled(pointerKey(session, join.ref.uri));
  await session.home.put(
    apiPath`/api/me/groups/${join.ref.uri}`,
    { role: join.role },
    { signal: session.signal() },
  );
}

/** What to tell the user when joining at the invite's provider `host` failed. */
export function joinFailureMessage(err: unknown, host: string): string {
  if (err instanceof GuestNotFederatedError) return err.message;
  if (err instanceof OfscpHttpError) {
    if (err.status === 403 && isFederationDenied(err.body)) {
      return `${host} does not accept members from your provider.`;
    }
    if (err.status === 404) return "This invite link is not valid, or it has expired.";
    if (err.status === 409) return "This invite link has been used up.";
    return detailOf(err) ?? `${host} refused the invite (${err.status}).`;
  }
  return err instanceof Error ? err.message : "Could not join the space.";
}

/** Why the pointer to a group just joined was not recorded, and whether trying again can help. */
export interface PointerFailure {
  readonly message: string;
  /** `false` when only a change elsewhere (the home provider's policy) would let it through. */
  readonly retry: boolean;
}

/**
 * What to tell the user when the pointer to a group they joined at `host` could
 * not be recorded at home: they are a member, but their other devices will not
 * list it. A `409` is the provider's cap on pointers (§5.7), which a retry does
 * not lift by itself: the user has to take another space off their list first.
 * A `403` `federation_denied` is the home provider's federation policy refusing
 * the group's provider (§5.7, §8), which no retry of the user's can change.
 */
export function pointerFailure(err: unknown, host: string): PointerFailure {
  const lead = "You joined, but the space could not be added to your list of spaces";
  if (err instanceof OfscpHttpError && err.status === 403 && isFederationDenied(err.body)) {
    return {
      message: `You joined, but your provider does not federate with ${host}, so the space can't be added to your list of spaces.`,
      retry: false,
    };
  }
  if (err instanceof OfscpHttpError && err.status === 409) {
    return { message: `${lead}: it is full. Remove a space from it, then try again.`, retry: true };
  }
  if (err instanceof OfscpHttpError) {
    return { message: `${lead} (${detailOf(err) ?? err.status}).`, retry: true };
  }
  return { message: `${lead}${err instanceof Error ? ` (${err.message})` : ""}.`, retry: true };
}

/** A problem's `detail`, if it has one (§2.6). */
function detailOf(err: OfscpHttpError): string | undefined {
  const detail = fieldOf(err.body, "detail");
  return typeof detail === "string" && detail !== "" ? detail : undefined;
}

/** The own member `name` of `value` when it is an object (parsed JSON), else `undefined`. */
function fieldOf(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Object.entries(value).find(([key]) => key === name)?.[1];
}
