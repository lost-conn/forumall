/**
 * Guest → EXISTING-account "merge" (Forumall extension over §4.8 / §4.1).
 *
 * The companion of the guest CLAIM (`provider/claim.ts`). Where claim renames a
 * guest into a brand-NEW, guaranteed-free handle, MERGE folds a guest's content
 * and identity into a PRE-EXISTING full account: a signed-in guest supplies that
 * account's handle + password (a login-equivalent credential check), and every
 * identity reference the guest holds is re-pointed at the target actor, the
 * guest's CURRENT device key(s) are re-bound to the target (so this device stays
 * logged in — now as the target), and finally the guest's `users` row is deleted.
 *
 * Because the target already exists, EVERY rewrite can collide with one of the
 * target's own rows, so — unlike claim — each table needs a conflict policy. The
 * confirmed policy (see the per-table notes inline) is roughly:
 *
 *  - device_keys           : RE-BIND to target (target gains the guest's device).
 *  - group_members         : role conflict → KEEP TARGET'S role (drop guest's),
 *                            but a group the guest owned gets the target as
 *                            its owner, with role `owner`;
 *                            else re-point (target joins with the guest's role).
 *  - privacy_settings,
 *    presence              : TARGET WINS (drop the guest's singleton row).
 *  - read_markers          : per scope keep MAX(guest, target) seq (the
 *                            further-forward); DM markers move with their
 *                            re-derived dmId (the guest's AND third parties').
 *  - groups.owner,
 *    messages.author,
 *    media.owner,
 *    invites.created_by,
 *    notification_endpoints,
 *    push_subscriptions     : pure TRANSFER (re-point; no unique tuple to clash).
 *  - reactions,
 *    notifications,
 *    notification_preferences,
 *    contacts (both sides),
 *    follows                : DEDUPE-then-transfer (drop guest's row when the
 *                             target already has the unique tuple, else re-point).
 *  - join_requests          : re-point; a pending request is dropped only when the
 *                             target has a PENDING one for the same group (§5.7).
 *  - dm_messages,
 *    dm_conversations,
 *    dm_reactions           : (`merge-dms.ts`) re-key to the target actor + recompute `dm_id`,
 *                             merging into the target's threads (conversations
 *                             coalesce to one row per (owner, dm_id), the
 *                             existing pointer winning; reactions dedupe on
 *                             their unique tuple). The guest↔target
 *                             conversation would become a conversation with
 *                             oneself and is DROPPED (§4.8.1).
 *  - messages / dm_messages
 *    client_message_id      : a moved message whose idempotency key collides
 *                             with an existing one has it CLEARED — re-keyed
 *                             messages are never dropped (§4.8.1).
 *
 * The target's OWN attributes (`is_admin`, password, display name, avatar, bio,
 * privacy) are NEVER touched — a merge only MOVES the guest's data in. All of the
 * above runs inside a single `db.sqlite.transaction(...)`.
 */
import { type GroupPointer, canonicalAuthority } from "@forumall/shared";
import { and, eq, isNotNull, sql } from "drizzle-orm";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import {
  type UserRow,
  bootstrapTokens,
  contacts,
  deviceKeys,
  follows,
  groupMembers,
  groups,
  invites,
  joinRequests,
  media,
  messages,
  notificationEndpoints,
  notificationPreferences,
  notifications,
  presence,
  privacySettings,
  pushSubscriptions,
  reactions,
  readMarkers,
  users,
} from "../db/schema.ts";
import { AppError } from "../http/errors.ts";
import { listGroupList, mergeGroupPointers } from "./group-list.ts";
import {
  type RoleChange,
  demoteGuestBesideOwner,
  isPartyToDisputedOwnership,
  promoteMergeTarget,
} from "./group-ownership.ts";
import { getPendingJoinRequest } from "./membership.ts";
import {
  dropGuestTargetConversation,
  mergeDmConversations,
  mergeDmMessages,
  mergeDmReactions,
} from "./merge-dms.ts";
import { hashPassword, verifyPassword } from "./password.ts";

/**
 * A precomputed Argon2id hash of a throwaway password, used as the verify target
 * on the unknown/passwordless-target path so the credential check costs (and
 * thus times) the same as a real one. Mirrors `http/auth.ts`'s dummy verify.
 */
let dummyHashCache: { hash: string; key: string } | null = null;
function dummyHash(params: { memoryKib: number; iterations: number; parallelism: number }): string {
  const key = `${params.memoryKib}:${params.iterations}:${params.parallelism}`;
  if (!dummyHashCache || dummyHashCache.key !== key) {
    dummyHashCache = { hash: hashPassword(" dummy-merge-target", params), key };
  }
  return dummyHashCache.hash;
}

/** Input to {@link mergeGuestIntoAccount}. */
export interface MergeGuestInput {
  /** The EXISTING full account's bare handle the guest is merging into. */
  readonly targetHandle: string;
  /** The target account's plaintext password (login-equivalent check). */
  readonly password: string;
}

/** Result of a successful {@link mergeGuestIntoAccount}. */
export interface MergeGuestResult {
  /** The target's canonical actor (`targetHandle@<domain>`). */
  readonly actor: string;
  /** The target's bare handle. */
  readonly handle: string;
  /** The target's group list (§5.7 My groups) as it was before the merge. */
  readonly groupListBefore: readonly GroupPointer[];
  /** Memberships of the guest demoted before the merge (§5.7). */
  readonly demoted: readonly RoleChange[];
  /** Memberships of the target given the guest's role `owner` (§4.8.1). */
  readonly promoted: readonly RoleChange[];
}

/**
 * Fold the guest account `guestHandle` into the EXISTING full account named
 * `input.targetHandle` after a login-equivalent password check. Re-points every
 * identity reference the guest holds at the target actor, resolving every
 * uniqueness collision per the module-header policy, re-binds the guest's device
 * key(s) to the target, and deletes the guest's `users` row + bootstrap tokens.
 *
 * Validation (in order):
 *  - the caller row must exist (`AppError.notFound`) and be a guest
 *    (`AppError.conflict` "account is already a full account");
 *  - the target must resolve (case-insensitively, as login does) to a row WITH a
 *    non-null password hash AND the password must verify — otherwise a uniform
 *    `AppError.unauthorized` ("invalid handle or password") after a dummy verify
 *    that equalizes timing (no target enumeration; a passwordless guest can never
 *    be a merge target);
 *  - the target must not be the caller itself (`AppError.conflict`);
 *  - the guest must not be a party to a disputed ownership (`AppError.conflict`).
 *
 * @param guestHandle the caller's (guest's) current bare handle.
 */
export function mergeGuestIntoAccount(
  db: Db,
  config: Config,
  guestHandle: string,
  input: MergeGuestInput,
): MergeGuestResult {
  const domain = canonicalAuthority(config.domain);

  // -- Caller must be an existing guest ------------------------------------
  const guestRow = db.drizzle
    .select()
    .from(users)
    .where(eq(users.handle, guestHandle))
    .limit(1)
    .all()[0] as UserRow | undefined;
  if (!guestRow) throw AppError.notFound({ detail: "no such user" });
  if (!guestRow.guest) {
    throw AppError.conflict({ detail: "account is already a full account" });
  }

  // -- Resolve the target (case-insensitive, as login does) ----------------
  const targetRow = db.drizzle
    .select()
    .from(users)
    .where(eq(users.handle, input.targetHandle))
    .limit(1)
    .all()[0] as UserRow | undefined;

  // Always run a verify so the unknown-handle, passwordless-target, and
  // wrong-password paths cost the same and produce a byte-identical 401 (no
  // target enumeration). A guest target has no password hash → never a valid
  // merge destination; treat a null hash like an unknown handle (dummy verify).
  let ok = false;
  if (targetRow?.passwordHash != null) {
    ok = verifyPassword(input.password, targetRow.passwordHash);
  } else {
    verifyPassword(input.password, dummyHash(config.argon2));
  }
  if (!ok || !targetRow) {
    throw AppError.unauthorized({ detail: "invalid handle or password" });
  }

  // Defensive: a guest's handle is `guest_…` and the target has a password, so
  // they can never be equal — but guard the degenerate "merge into self" anyway.
  if (targetRow.handle === guestHandle) {
    throw AppError.conflict({ detail: "cannot merge an account into itself" });
  }

  const targetHandle = targetRow.handle;
  const guestActor = `${guestHandle}@${domain}`;
  const targetActor = `${targetHandle}@${domain}`;

  const groupListBefore = listGroupList(db, domain, targetHandle);

  const roleChanges = db.sqlite.transaction(() => {
    // Nobody knows whether the guest has an ownership to bring (§5.7).
    if (isPartyToDisputedOwnership(db, guestActor)) {
      throw AppError.conflict({
        detail: "you cannot merge while the ownership of a group you own or owned is disputed",
      });
    }
    // Role `owner` beside a group's owner is not carried over (§4.8.1).
    const demoted = demoteGuestBesideOwner(db, domain, guestActor);
    const promoted = promoteMergeTarget(db, domain, guestActor, targetActor);

    mergeDeviceKeys(db, guestHandle, targetHandle);
    mergeGroupMembers(db, guestActor, targetActor);
    mergeSingletonState(db, guestHandle);
    mergeTransferredColumns(db, guestHandle, guestActor, targetHandle, targetActor);
    mergeReactions(db, guestActor, targetActor);
    mergeNotifications(db, guestHandle, targetHandle);
    mergeNotificationPreferences(db, guestHandle, targetHandle);
    mergeContacts(db, guestHandle, guestActor, targetHandle, targetActor);
    mergeFollows(db, guestHandle, targetHandle);
    mergeGroupPointers(db, guestHandle, targetHandle);
    mergeJoinRequests(db, guestActor, targetActor);

    // DM re-keying + thread merge (recompute dm_id from the target actor). The
    // guest↔target conversation is dropped first; conversations re-key their
    // read markers, so the generic marker merge runs after them.
    dropGuestTargetConversation(db, guestActor, targetActor);
    mergeDmMessages(db, guestHandle, guestActor, targetHandle, targetActor);
    mergeDmConversations(db, guestHandle, guestActor, targetHandle, targetActor);
    mergeDmReactions(db, guestActor, targetActor);
    mergeReadMarkers(db, guestHandle, targetHandle);

    // Finally: the guest is fully merged in; drop its row + ephemeral tokens.
    db.drizzle.delete(bootstrapTokens).where(eq(bootstrapTokens.handle, guestHandle)).run();
    db.drizzle.delete(users).where(eq(users.handle, guestHandle)).run();

    return { demoted, promoted };
  })();

  return { actor: targetActor, handle: targetHandle, groupListBefore, ...roleChanges };
}

// ===========================================================================
// Per-table merge helpers
// ===========================================================================

/**
 * device_keys: RE-BIND the guest's device key(s) to the target. The keyId +
 * keypair are unchanged; the same private key now signs as the target. Key ids
 * are globally unique so there is no collision (the target simply gains a device).
 */
function mergeDeviceKeys(db: Db, guestHandle: string, targetHandle: string): void {
  db.drizzle
    .update(deviceKeys)
    .set({ userHandle: targetHandle })
    .where(eq(deviceKeys.userHandle, guestHandle))
    .run();
}

/**
 * group_members: for each group the guest belongs to, if the target is ALREADY a
 * member, DROP the guest's row (target keeps its role, by now `owner` where the
 * guest was the owner: {@link promoteMergeTarget}); otherwise
 * re-point the guest's row to the target actor (target joins with the guest's
 * role). The PK is (group_id, user).
 */
function mergeGroupMembers(db: Db, guestActor: string, targetActor: string): void {
  const guestMemberships = db.drizzle
    .select()
    .from(groupMembers)
    .where(eq(groupMembers.user, guestActor))
    .all();
  for (const m of guestMemberships) {
    const targetAlready = db.drizzle
      .select({ user: groupMembers.user })
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, m.groupId), eq(groupMembers.user, targetActor)))
      .limit(1)
      .all()[0];
    if (targetAlready) {
      // Role conflict → keep target's role, drop the guest's membership.
      db.drizzle
        .delete(groupMembers)
        .where(and(eq(groupMembers.groupId, m.groupId), eq(groupMembers.user, guestActor)))
        .run();
    } else {
      db.drizzle
        .update(groupMembers)
        // An entry new to the target's group list (§5.7 My groups).
        .set({ user: targetActor, entryChangedAt: Date.now() })
        .where(and(eq(groupMembers.groupId, m.groupId), eq(groupMembers.user, guestActor)))
        .run();
    }
  }
}

/**
 * Singleton owned state (privacy_settings, presence): TARGET WINS. The target's
 * own settings/presence are authoritative; simply DROP the guest's rows. (Both
 * are keyed by `handle`, so re-pointing would collide with the target's row.)
 */
function mergeSingletonState(db: Db, guestHandle: string): void {
  db.drizzle.delete(privacySettings).where(eq(privacySettings.handle, guestHandle)).run();
  db.drizzle.delete(presence).where(eq(presence.handle, guestHandle)).run();
}

/**
 * read_markers: per (handle, scopeId) keep the HIGHER `lastReadSeq`. If the
 * target already has a marker for that scope, bump it to max(guest, target) and
 * drop the guest's row; otherwise re-point the guest's row to the target. PK is
 * (handle, scopeId).
 */
function mergeReadMarkers(db: Db, guestHandle: string, targetHandle: string): void {
  const guestMarkers = db.drizzle
    .select()
    .from(readMarkers)
    .where(eq(readMarkers.handle, guestHandle))
    .all();
  for (const gm of guestMarkers) {
    const targetMarker = db.drizzle
      .select()
      .from(readMarkers)
      .where(and(eq(readMarkers.handle, targetHandle), eq(readMarkers.scopeId, gm.scopeId)))
      .limit(1)
      .all()[0];
    if (targetMarker) {
      if (gm.lastReadSeq > targetMarker.lastReadSeq) {
        db.drizzle
          .update(readMarkers)
          .set({ lastReadSeq: gm.lastReadSeq, updatedAt: Date.now() })
          .where(and(eq(readMarkers.handle, targetHandle), eq(readMarkers.scopeId, gm.scopeId)))
          .run();
      }
      db.drizzle
        .delete(readMarkers)
        .where(and(eq(readMarkers.handle, guestHandle), eq(readMarkers.scopeId, gm.scopeId)))
        .run();
    } else {
      db.drizzle
        .update(readMarkers)
        .set({ handle: targetHandle })
        .where(and(eq(readMarkers.handle, guestHandle), eq(readMarkers.scopeId, gm.scopeId)))
        .run();
    }
  }
}

/**
 * Pure transfers (no unique tuple to clash with the target): re-point the
 * guest's references to the target. Bare-handle columns → targetHandle; full
 * actor columns → targetActor.
 */
function mergeTransferredColumns(
  db: Db,
  guestHandle: string,
  guestActor: string,
  targetHandle: string,
  targetActor: string,
): void {
  // Full-actor columns.
  db.drizzle.update(groups).set({ owner: targetActor }).where(eq(groups.owner, guestActor)).run();
  // §4.8.1: a moved channel message whose idempotency key (author, channelId,
  // clientMessageId) collides with one of the target's has its clientMessageId
  // cleared — never dropped, and the unique index never fails the merge.
  db.drizzle
    .update(messages)
    .set({ clientMessageId: null })
    .where(
      and(
        eq(messages.author, guestActor),
        isNotNull(messages.clientMessageId),
        sql`EXISTS (SELECT 1 FROM messages AS m2 WHERE m2.author = ${targetActor} AND m2.channel_id = ${messages.channelId} AND m2.client_message_id = ${messages.clientMessageId})`,
      ),
    )
    .run();
  db.drizzle
    .update(messages)
    .set({ author: targetActor })
    .where(eq(messages.author, guestActor))
    .run();
  db.drizzle.update(media).set({ owner: targetActor }).where(eq(media.owner, guestActor)).run();
  db.drizzle
    .update(invites)
    .set({ createdBy: targetActor })
    .where(eq(invites.createdBy, guestActor))
    .run();

  // Bare-handle columns.
  db.drizzle
    .update(notificationEndpoints)
    .set({ owner: targetHandle })
    .where(eq(notificationEndpoints.owner, guestHandle))
    .run();
  db.drizzle
    .update(pushSubscriptions)
    .set({ recipient: targetHandle })
    .where(eq(pushSubscriptions.recipient, guestHandle))
    .run();
}

/**
 * reactions: dedupe-then-transfer on the unique (message_id, author, key) tuple.
 * If the target already reacted to the same message with the same key, drop the
 * guest's row; otherwise re-point its author to the target.
 */
function mergeReactions(db: Db, guestActor: string, targetActor: string): void {
  const guestReactions = db.drizzle
    .select()
    .from(reactions)
    .where(eq(reactions.author, guestActor))
    .all();
  for (const r of guestReactions) {
    const dup = db.drizzle
      .select({ id: reactions.id })
      .from(reactions)
      .where(
        and(
          eq(reactions.messageId, r.messageId),
          eq(reactions.author, targetActor),
          eq(reactions.key, r.key),
        ),
      )
      .limit(1)
      .all()[0];
    if (dup) {
      db.drizzle.delete(reactions).where(eq(reactions.id, r.id)).run();
    } else {
      db.drizzle.update(reactions).set({ author: targetActor }).where(eq(reactions.id, r.id)).run();
    }
  }
}

/**
 * notifications: dedupe-then-transfer on the unique
 * (recipient, type, source_message_id) tuple.
 */
function mergeNotifications(db: Db, guestHandle: string, targetHandle: string): void {
  const guestNotifs = db.drizzle
    .select()
    .from(notifications)
    .where(eq(notifications.recipient, guestHandle))
    .all();
  for (const n of guestNotifs) {
    const dup = db.drizzle
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipient, targetHandle),
          eq(notifications.type, n.type),
          eq(notifications.sourceMessageId, n.sourceMessageId),
        ),
      )
      .limit(1)
      .all()[0];
    if (dup) {
      db.drizzle.delete(notifications).where(eq(notifications.id, n.id)).run();
    } else {
      db.drizzle
        .update(notifications)
        .set({ recipient: targetHandle })
        .where(eq(notifications.id, n.id))
        .run();
    }
  }
}

/**
 * notification_preferences: dedupe-then-transfer on the unique
 * (owner, scope_type, scope_id) tuple. The target's preference wins on a clash.
 */
function mergeNotificationPreferences(db: Db, guestHandle: string, targetHandle: string): void {
  const guestPrefs = db.drizzle
    .select()
    .from(notificationPreferences)
    .where(eq(notificationPreferences.owner, guestHandle))
    .all();
  for (const p of guestPrefs) {
    const dup = db.drizzle
      .select({ id: notificationPreferences.id })
      .from(notificationPreferences)
      .where(
        and(
          eq(notificationPreferences.owner, targetHandle),
          eq(notificationPreferences.scopeType, p.scopeType),
          eq(notificationPreferences.scopeId, p.scopeId),
        ),
      )
      .limit(1)
      .all()[0];
    if (dup) {
      db.drizzle.delete(notificationPreferences).where(eq(notificationPreferences.id, p.id)).run();
    } else {
      db.drizzle
        .update(notificationPreferences)
        .set({ owner: targetHandle })
        .where(eq(notificationPreferences.id, p.id))
        .run();
    }
  }
}

/**
 * contacts: BOTH directions, dedupe-then-transfer on the PK (owner, user).
 *
 *  - the guest's OWN outgoing rows (`owner = guestHandle`): re-point `owner` to
 *    targetHandle unless the target already has a row for that `user`; drop on
 *    clash. (A row where the guest contacts the target itself, `user =
 *    targetActor`, would create a self-contact — drop it.)
 *  - OTHERS' rows pointing AT the guest (`user = guestActor`): re-point `user`
 *    to targetActor unless that owner already has a row for the target; drop on
 *    clash. (The target's own row pointing at the guest becomes a self-contact —
 *    drop it.)
 */
function mergeContacts(
  db: Db,
  guestHandle: string,
  guestActor: string,
  targetHandle: string,
  targetActor: string,
): void {
  // Guest's outgoing rows.
  const outgoing = db.drizzle.select().from(contacts).where(eq(contacts.owner, guestHandle)).all();
  for (const c of outgoing) {
    // A guest→target row would become target→target (self-contact): drop it.
    const wouldSelf = c.user === targetActor;
    const dup =
      !wouldSelf &&
      db.drizzle
        .select({ owner: contacts.owner })
        .from(contacts)
        .where(and(eq(contacts.owner, targetHandle), eq(contacts.user, c.user)))
        .limit(1)
        .all()[0];
    if (wouldSelf || dup) {
      db.drizzle
        .delete(contacts)
        .where(and(eq(contacts.owner, guestHandle), eq(contacts.user, c.user)))
        .run();
    } else {
      db.drizzle
        .update(contacts)
        .set({ owner: targetHandle })
        .where(and(eq(contacts.owner, guestHandle), eq(contacts.user, c.user)))
        .run();
    }
  }

  // Others' rows pointing AT the guest.
  const incoming = db.drizzle.select().from(contacts).where(eq(contacts.user, guestActor)).all();
  for (const c of incoming) {
    // The target's own row pointing at the guest would become a self-contact.
    const wouldSelf = c.owner === targetHandle;
    const dup =
      !wouldSelf &&
      db.drizzle
        .select({ owner: contacts.owner })
        .from(contacts)
        .where(and(eq(contacts.owner, c.owner), eq(contacts.user, targetActor)))
        .limit(1)
        .all()[0];
    if (wouldSelf || dup) {
      db.drizzle
        .delete(contacts)
        .where(and(eq(contacts.owner, c.owner), eq(contacts.user, guestActor)))
        .run();
    } else {
      db.drizzle
        .update(contacts)
        .set({ user: targetActor })
        .where(and(eq(contacts.owner, c.owner), eq(contacts.user, guestActor)))
        .run();
    }
  }
}

/**
 * follows: dedupe-then-transfer on the PK (owner, channel). If the target already
 * follows that channel, drop the guest's row; else re-point `owner`.
 */
function mergeFollows(db: Db, guestHandle: string, targetHandle: string): void {
  const guestFollows = db.drizzle
    .select()
    .from(follows)
    .where(eq(follows.owner, guestHandle))
    .all();
  for (const f of guestFollows) {
    const dup = db.drizzle
      .select({ owner: follows.owner })
      .from(follows)
      .where(and(eq(follows.owner, targetHandle), eq(follows.channel, f.channel)))
      .limit(1)
      .all()[0];
    if (dup) {
      db.drizzle
        .delete(follows)
        .where(and(eq(follows.owner, guestHandle), eq(follows.channel, f.channel)))
        .run();
    } else {
      db.drizzle
        .update(follows)
        .set({ owner: targetHandle })
        .where(and(eq(follows.owner, guestHandle), eq(follows.channel, f.channel)))
        .run();
    }
  }
}

/**
 * join_requests: the target's PENDING request for a group wins over the guest's
 * pending one (at most one is pending per (group, user), §5.7); every other
 * request moves. A decided target request never displaces a pending one — a deny
 * is not a ban — nor does the target already being a member: §5.7 lets a member
 * have a pending request, whose approval keeps the existing membership.
 */
function mergeJoinRequests(db: Db, guestActor: string, targetActor: string): void {
  const guestRequests = db.drizzle
    .select()
    .from(joinRequests)
    .where(eq(joinRequests.user, guestActor))
    .all();
  for (const jr of guestRequests) {
    if (jr.state === "pending" && getPendingJoinRequest(db, jr.groupId, targetActor)) {
      db.drizzle.delete(joinRequests).where(eq(joinRequests.id, jr.id)).run();
    } else {
      db.drizzle
        .update(joinRequests)
        .set({ user: targetActor })
        .where(eq(joinRequests.id, jr.id))
        .run();
    }
  }
}
