/**
 * Guest rules (spec §4.8). Binding: a guest account is created on the group's provider
 * and **bound to the group it joined** (`users.guest_group_id`). The binding
 * outlives the membership: a guest that left or was removed may rejoin that
 * group, always as `guest`, and never becomes a member of any other group,
 * whichever path it tries: redeeming an invite
 * (`POST /api/invites/{token}/redeem`), `POST /api/groups/{groupId}/join`, the
 * channel-join alias (which answers as a group join, §8.2), approval of a join
 * request, or creating a group of its own (`POST /api/groups`, which would make
 * it that group's owner).
 *
 * Each refusal is `403` `forbidden`, and so is any join by a guest whose
 * `expiresAt` has passed, its own group included. Callers check only after the
 * already-a-member case, so a guest's requests about a group it is in keep their
 * normal answers (e.g. a `/redeem` of its own group's invite → `200` with its
 * current role).
 *
 * Role: a guest's role is always `guest`, so a role change may give it no other
 * ({@link refuseGuestRoleChange}). A guest that owned a group before that rule
 * stays its owner until it transfers the ownership, and then becomes `guest`.
 *
 * Only a LOCAL actor can be one of our guests: guest accounts are provider-local
 * and never federated (§4.8), so a remote actor (no `localHandle`) is never
 * treated as a guest here.
 */
import { canonicalAuthority } from "@forumall/shared";

import type { Db } from "../db/index.ts";
import { getUserRow } from "../provider/guests.ts";
import { localHandleOfUserRef } from "../provider/user-refs.ts";
import { AppError } from "./errors.ts";
import type { AuthenticatedActor } from "./types.ts";

type LocalIdentity = Pick<AuthenticatedActor, "localHandle">;

/**
 * The local identity of a stored actor (`handle@domain`, e.g. a membership's or
 * join request's `user`): empty when it is not a user of this provider
 * (`domain`), so a remote actor whose handle equals a local guest's is no guest.
 */
export function localIdentityOf(db: Db, domain: string, user: string): LocalIdentity {
  const handle = localHandleOfUserRef(db, canonicalAuthority(domain), user);
  return handle === null ? {} : { localHandle: handle };
}

/** The account row of `actor` when it is one of this provider's guests (§4.8). */
function guestRow(db: Db, actor: LocalIdentity) {
  const row = actor.localHandle === undefined ? null : getUserRow(db, actor.localHandle);
  return row?.guest === true ? row : null;
}

/**
 * Admit `actor` (not yet a member) to `groupId` and return whether it joins as a
 * guest, in which case its role is `guest` whatever the path would grant (§4.8).
 * Throws `403` for a guest past its `expiresAt` or bound to another group (or
 * with no recorded binding: an account from before it was stored).
 */
export function admitJoiner(db: Db, actor: LocalIdentity, groupId: string): { guest: boolean } {
  const row = guestRow(db, actor);
  if (!row) return { guest: false };
  if (row.expiresAt !== null && Date.now() >= row.expiresAt) {
    throw AppError.forbidden({ detail: "this guest account has expired (§4.8)" });
  }
  if (row.guestGroupId !== groupId) {
    throw AppError.forbidden({
      detail: "a guest account is bound to the group it joined and cannot join another (§4.8)",
    });
  }
  return { guest: true };
}

/** The role a join under the group's `joinPolicy` grants `actor` (§5.7); see {@link admitJoiner}. */
export function joinPolicyRole(db: Db, actor: LocalIdentity, groupId: string): "guest" | "member" {
  return admitJoiner(db, actor, groupId).guest ? "guest" : "member";
}

/** Whether `actor` is one of this provider's guest accounts (§4.8). */
export function isGuest(db: Db, actor: LocalIdentity): boolean {
  return guestRow(db, actor) !== null;
}

/**
 * Throw `403` when a role change would give `member`, a guest account, any role
 * but `guest` (§4.8, §5.7): an ownership transfer and a role the group does not
 * define included.
 */
export function refuseGuestRoleChange(db: Db, member: LocalIdentity, role: string): void {
  if (role !== "guest" && isGuest(db, member)) {
    throw AppError.forbidden({ detail: "a guest account's role is always `guest` (§4.8)" });
  }
}

/** Throw `403` when `actor` is a guest: it may not own a group of its own (§4.8). */
export function refuseGuestGroupCreation(db: Db, actor: LocalIdentity): void {
  if (guestRow(db, actor)) {
    throw AppError.forbidden({
      detail: "a guest account is bound to the group it joined and cannot create another (§4.8)",
    });
  }
}
