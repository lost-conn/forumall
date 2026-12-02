/**
 * Request-side helpers shared by the DM routers (§7.4, §8.3): path params,
 * local inbox-owner resolution, who is a participant, which stored copy a
 * request names, viewer scoping and reaction-key validation.
 */
import { canonicalActor, canonicalAuthority, deriveDmId, isPathSegment } from "@forumall/shared";
import type { Context } from "hono";
import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { type DmMessageRow, users } from "../db/schema.ts";
import {
  type DmViewer,
  getDmConversationRow,
  getDmMessageRow,
  isDmParticipant,
} from "../provider/dms.ts";
import { AppError } from "./errors.ts";
import type { AppBindings, AuthenticatedActor } from "./types.ts";

/** Max length of a DM reaction key. The channel reaction routes set no bound. */
const MAX_REACTION_KEY_LENGTH = 64;

/** Read a path param guaranteed present by the mounted route. */
export function requireParam(c: Context<AppBindings>, name: string): string {
  return c.req.param(name) ?? "";
}

/**
 * Resolve the LOCAL inbox owner for a `(author, dmId)` pair — the local user
 * `u` whose derived dmId with `author` equals `dmId` (§8.3 recipient
 * resolution, O(n) over local users). Returns the bare local handle, or `null`
 * if no local user is the recipient (i.e. the inbox lives on a remote provider).
 */
export function resolveLocalDmOwner(
  db: Db,
  config: Config,
  author: string,
  dmId: string,
): string | null {
  const authority = canonicalAuthority(config.domain);
  const localUsers = db.drizzle.select({ handle: users.handle }).from(users).all();
  for (const u of localUsers) {
    if (deriveDmId(author, `${u.handle}@${authority}`) === dmId) return u.handle;
  }
  return null;
}

/** Who is asking: the full actor, and the local handle when the actor is local. */
export interface DmCaller {
  readonly actor: string;
  /** Set only for a user of THIS provider (`AuthenticatedActor.localHandle`). */
  readonly localHandle?: string;
}

/**
 * Whether `caller` is a participant of `dmId` here (§7.4 "Non-participants
 * answer as unknown"): `dmId` is derived from the caller and some other actor,
 * at least one of the two local. Where the other actor is a local user — for a
 * remote caller, and for a local caller whose counterparty is local — that is
 * decided by derivation ({@link resolveLocalDmOwner}), with or without any
 * message yet. A local caller whose counterparty is remote is known only from
 * what is held for them under `dmId`: a consistent conversation row (an inbox
 * message or a pointer). Every DM path that names a `dmId` decides with this
 * (or, for a message, {@link locateDmMessage}, which implies it).
 */
export function isDmCallerParticipant(
  db: Db,
  config: Config,
  caller: DmCaller,
  dmId: string,
): boolean {
  const authority = canonicalAuthority(config.domain);
  if (
    caller.localHandle !== undefined &&
    isDmParticipant(db, caller.localHandle, dmId, authority)
  ) {
    return true;
  }
  return resolveLocalDmOwner(db, config, caller.actor, dmId) !== null;
}

/** A stored DM message a request names, and whose inbox holds it. */
export interface HeldDmMessage {
  readonly row: DmMessageRow;
  /** The local inbox owner's bare handle. */
  readonly owner: string;
  /** The inbox owner's full actor. */
  readonly ownerActor: string;
  /** The conversation's two participants: the caller and the other. */
  readonly participants: readonly [string, string];
}

/**
 * The copy of `{dmId}`/`{messageId}` this provider holds that `caller` may
 * act on, or `null` (answered `404` alike for a missing message, an unknown
 * `dmId` and a non-participant, §7.4). Storage follows the message (§8.3): a DM
 * is held only in its recipient's inbox, so what decides is where it lives, not
 * whether the caller has a conversation row (one who has only sent has none).
 * First match wins:
 *
 *  | # | where the message is                           | inbox owner         |
 *  |---|------------------------------------------------|---------------------|
 *  | a | the CALLER's own local inbox (received)        | the caller          |
 *  | b | the inbox of the local user `u` with           | `u` (the caller     |
 *  |   | deriveDmId(caller, u@authority) = {dmId}       | sent it)            |
 *  | c | neither                                        | `null` → `404`      |
 *
 * (a) needs a local handle: a remote caller's bare handle names a user of its
 * own provider and never selects a local inbox, so it goes straight to (b),
 * which derives the inbox from the full actor. (b) cannot leak: it resolves
 * only a conversation the caller is part of. A message held for a remote
 * counterparty is (c): it lives on that provider, and no provider forwards
 * (§7.4).
 */
export function locateDmMessage(
  db: Db,
  config: Config,
  caller: DmCaller,
  dmId: string,
  messageId: string,
): HeldDmMessage | null {
  const authority = canonicalAuthority(config.domain);
  const me = caller.localHandle;
  if (me !== undefined) {
    const own = getDmMessageRow(db, me, dmId, messageId);
    // Its conversation row is written with every inbox message; a copy without
    // a consistent one names no counterparty, so nothing is done with it.
    const other = own ? counterpartyOf(db, me, dmId, authority) : null;
    if (own && other !== null) {
      return { row: own, owner: me, ownerActor: caller.actor, participants: [caller.actor, other] };
    }
  }
  const owner = resolveLocalDmOwner(db, config, caller.actor, dmId);
  const row = owner !== null ? getDmMessageRow(db, owner, dmId, messageId) : null;
  if (owner === null || !row) return null;
  const ownerActor = `${owner}@${authority}`;
  return { row, owner, ownerActor, participants: [caller.actor, ownerActor] };
}

/**
 * The other actor in `dmId` from the perspective of the LOCAL inbox `owner`, or
 * `null`. `owner` is a local handle (the inbox key) — a remote caller has no
 * inbox here, so callers must not reach for this with a foreign handle.
 */
export function counterpartyOf(db: Db, owner: string, dmId: string, domain: string): string | null {
  // An inconsistent pointer (§7.4) resolves to `null`, so it never causes a
  // fan-out. Served in canonical form.
  const row = getDmConversationRow(db, owner, dmId, domain);
  return row ? canonicalActor(row.counterparty) : null;
}

/**
 * The {@link DmViewer} for an authenticated caller. A LOCAL caller sees both what
 * they authored and their own inbox; a REMOTE caller (§4.6) — legitimately
 * reading/mutating a thread on the recipient's provider (§8.3) — is scoped to the
 * rows they AUTHORED, never to a local inbox that merely shares their handle.
 */
export function dmViewerOf(actor: AuthenticatedActor): DmViewer {
  return {
    actor: actor.actor,
    ...(actor.localHandle !== undefined ? { localHandle: actor.localHandle } : {}),
  };
}

/** The host (domain) part of `handle@domain`, canonicalized; "" if malformed. */
export function domainOf(actor: string): string {
  const at = actor.lastIndexOf("@");
  if (at <= 0 || at === actor.length - 1) return "";
  return canonicalAuthority(actor.slice(at + 1));
}

/**
 * Refuse with `400` the `key` of a reaction add that is over-long or not one
 * path segment (`.`, `..`; §7.1). Judged at the add's last step, after every
 * `404`: a remove has no such rule (one naming no held reaction removes nothing).
 */
export function assertValidReactionKey(key: string): void {
  if (!isPathSegment(key) || key.length > MAX_REACTION_KEY_LENGTH) {
    throw AppError.badRequest({ detail: "invalid reaction key" });
  }
}
