/**
 * What the provider's operator may do about a disputed ownership (spec §5.7 "The
 * group's owner"): settle it by naming a member with a full account and, when the
 * group has no such member, add one or remove the group. These are not requests,
 * so the rules of `group-ownership.ts` that hold members in place do not apply.
 *
 * Each act checks and writes in one transaction and refuses anything else with an
 * {@link OperatorRefusal}. Nothing is published here: the caller
 * (`operator/commands.ts`, in the running server) tells the connected clients after
 * the commit.
 *
 * Who has a full account ({@link accountOf}) is told by the CURRENT authority. A
 * member under another one who has the handle of a guest account may be that guest,
 * from before this provider was renamed. Such a member is never named, whatever
 * `guestJudge` would say: a wrong demotion can be corrected, a guest owner cannot.
 * A former member of this provider who has no account here any more cannot be told
 * from a remote user (how a provider that changed its DOMAIN is to treat these is
 * an open question of the specification).
 */
import { type Member, UserRefSchema, canonicalActor } from "@forumall/shared";
import { eq } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import { groups } from "../db/schema.ts";
import { loggable } from "../lib/loggable.ts";
import { SETTLED_SQL } from "./group-ownership.ts";
import { getUserRow } from "./guests.ts";
import { addMember, getMemberRow, rowToMember, setMemberRole } from "./membership.ts";
import { demoteDue } from "./owner-demotions.ts";

/** An act the operator may not do, or that has nothing to act on. Nothing was changed. */
export class OperatorRefusal extends Error {}

/**
 * What a member's account is. Only `local` and `remote` are full accounts.
 * `maybe-guest`: under another authority, with the handle of a guest account.
 */
export type Account = "local" | "remote" | "guest" | "maybe-guest" | "none";

export function isFullAccount(account: Account): boolean {
  return account === "local" || account === "remote";
}

interface StoredMember {
  readonly user: string;
  readonly role: string;
  /** Whether the account here with this member's handle is a guest; null when there is none. */
  readonly guest: number | null;
}

/** The account of a stored member; `host` is this provider's canonical authority. */
function accountOf({ user, guest }: StoredMember, host: string): Account {
  // Nobody can be authenticated under a name that is not a canonical actor.
  if (!isActor(user)) return "none";
  if (user.endsWith(`@${host}`)) {
    if (guest === null) return "none";
    return guest === 1 ? "guest" : "local";
  }
  // Guests are never federated (§4.8), so a remote user has a full account.
  return guest === 1 ? "maybe-guest" : "remote";
}

function isActor(user: string): boolean {
  return UserRefSchema.safeParse(user).success && canonicalActor(user) === user;
}

/** Why a member with `account` cannot be named the owner. */
function whyNotFull(account: Account, user: string): string {
  const name = loggable(user);
  switch (account) {
    case "guest":
      return `${name} is a guest account; the owner must have a full account`;
    case "maybe-guest":
      return `${name} has the handle of a guest account of this provider and may be that guest, from before a change of DOMAIN; the owner must have a full account`;
    default:
      return `${name} is not an account that anyone can use; the owner must have a full account`;
  }
}

export interface MemberStanding {
  readonly user: string;
  readonly role: string;
  readonly account: Account;
}

interface GroupRef {
  readonly rowid: number;
  readonly id: string;
  readonly name: string;
  readonly owner: string;
}

export interface DisputedGroup extends GroupRef {
  readonly members: readonly MemberStanding[];
}

/** The members of a group. By rowid: see `group-ownership-report.ts`. */
function membersOf(db: Db, rowid: number, host: string): MemberStanding[] {
  return db.sqlite
    .query<StoredMember, [number]>(
      `SELECT m.user, m.role, u.guest
         FROM groups g
         JOIN group_members m ON m.group_id = g.id
         LEFT JOIN users u ON u.handle = substr(m.user, 1, instr(m.user, '@') - 1)
        WHERE g.rowid = ? ORDER BY m.user`,
    )
    .all(rowid)
    .map((m) => ({ user: m.user, role: m.role, account: accountOf(m, host) }));
}

/** Every group whose ownership is disputed, with all of its members. */
export function listDisputedGroups(db: Db, host: string): DisputedGroup[] {
  return db.sqlite
    .query<GroupRef, []>(
      `SELECT g.rowid, g.id, g.name, g.owner FROM groups AS g WHERE NOT ${SETTLED_SQL} ORDER BY g.id`,
    )
    .all()
    .map((group) => ({ ...group, members: membersOf(db, group.rowid, host) }));
}

/** The disputed group `groupId`; refuses when there is none, or it is not disputed. */
function requireDisputed(db: Db, host: string, groupId: string): DisputedGroup {
  const group = db.sqlite
    .query<GroupRef & { settled: number }, [string]>(
      `SELECT g.rowid, g.id, g.name, g.owner, ${SETTLED_SQL} AS settled
         FROM groups AS g WHERE g.id = ?`,
    )
    .get(groupId);
  if (group === null) throw new OperatorRefusal(`there is no group ${loggable(groupId)}`);
  if (group.settled === 1) {
    throw new OperatorRefusal(
      `the ownership of ${loggable(groupId)} is not disputed: its owner is ${loggable(group.owner)}`,
    );
  }
  return { ...group, members: membersOf(db, group.rowid, host) };
}

export interface Settlement {
  readonly groupId: string;
  readonly owner: string;
  /** Who the `owner` field named before; it may be `owner` already. */
  readonly formerField: string;
  /** The role the owner had before; it may be `owner` already. */
  readonly formerRole: string;
  readonly demoted: readonly { readonly user: string; readonly role: "admin" | "guest" }[];
  /** Other holders of role `owner` who keep it until it can be told whether they are guests. */
  readonly pending: readonly (Pick<MemberStanding, "user" | "account"> & {
    readonly why: string;
  })[];
  /** The memberships whose role changed, as they are now: the subjects of `member.updated`. */
  readonly changed: readonly Member[];
}

/**
 * Settle the disputed ownership of `groupId` on its member `owner`: the `owner`
 * field and that member's role are set, and every other holder of role `owner` is
 * demoted exactly as the boot step does (`demoteDue`), one who cannot be judged
 * staying due. `domain` is the configured authority (`migrationDomain`), if any.
 */
export function settleOwnership(
  db: Db,
  authority: { readonly host: string; readonly domain: string | undefined },
  groupId: string,
  owner: string,
): Settlement {
  return db.sqlite.transaction((): Settlement => {
    const group = requireDisputed(db, authority.host, groupId);
    const actor = canonicalActor(owner) ?? owner;
    const find = (name: string) => group.members.find(({ user }) => user === name);
    // The name as given, too: a stored one that is not canonical is told apart.
    const named = find(actor) ?? find(owner);
    if (named === undefined) {
      throw new OperatorRefusal(
        `${loggable(owner)} is not a member of ${loggable(groupId)}; the owner must be one`,
      );
    }
    const { user, account, role: formerRole } = named;
    if (!isFullAccount(account)) throw new OperatorRefusal(whyNotFull(account, user));

    const member = setMemberRole(db, groupId, user, "owner");
    db.drizzle
      .update(groups)
      .set({ owner: user, updatedAt: Date.now() })
      .where(eq(groups.id, groupId))
      .run();
    db.sqlite
      .query<null, [string, string]>(
        `UPDATE group_members SET owner_demotion = CASE user WHEN ?1 THEN NULL ELSE 'due' END
          WHERE group_id = ?2 AND role = 'owner'`,
      )
      .run(user, groupId);
    const { demoted, pending } = demoteDue(db, authority.domain, group.rowid);
    return {
      groupId,
      owner: user,
      formerField: group.owner,
      formerRole,
      demoted,
      pending: pending.map(({ user: other, why }) => ({
        user: other,
        account: find(other)?.account ?? "none",
        why,
      })),
      changed: [
        ...(formerRole === "owner" ? [] : [member]),
        ...demoted.flatMap((other) => {
          // No `Member` can carry a name that is not an actor, and no client has it.
          const row = isActor(other.user) ? getMemberRow(db, groupId, other.user) : null;
          return row ? [rowToMember(row)] : [];
        }),
      ],
    };
  })();
}

function refuseBesideFullAccount(group: DisputedGroup, act: string): void {
  const full = group.members.find(({ account }) => isFullAccount(account));
  if (full !== undefined) {
    throw new OperatorRefusal(
      `${loggable(group.id)} has a member with a full account, ${loggable(full.user)}: ${act} only when there is none; settle the ownership by naming one`,
    );
  }
}

/**
 * Add the full account `user` of this provider, with role `member`, to the disputed
 * group `groupId` that has no member with a full account. Only accounts here can be
 * looked up, so nobody is added from another provider. Returns the new member's actor.
 */
export function addMemberToDisputed(db: Db, host: string, groupId: string, user: string): string {
  return db.sqlite.transaction((): string => {
    const group = requireDisputed(db, host, groupId);
    refuseBesideFullAccount(group, "a member is added");
    const actor = canonicalActor(user);
    if (actor === null || !actor.endsWith(`@${host}`)) {
      throw new OperatorRefusal(
        `${loggable(user)} is not an account of this provider (handle@${host}); only one of these can be added`,
      );
    }
    const account = getUserRow(db, actor.slice(0, actor.indexOf("@")));
    if (account === null) {
      throw new OperatorRefusal(`this provider has no account ${loggable(actor)}`);
    }
    if (account.guest) throw new OperatorRefusal(whyNotFull("guest", actor));
    addMember(db, groupId, actor, "member");
    return actor;
  })();
}

/**
 * The disputed group `groupId`, if the operator may remove it: it has no member who
 * has a full account, nor one of whom that cannot be told. The caller removes it.
 */
export function requireRemovable(db: Db, host: string, groupId: string): DisputedGroup {
  const group = requireDisputed(db, host, groupId);
  refuseBesideFullAccount(group, "the group is removed");
  const unclear = group.members.find(({ account }) => account === "maybe-guest");
  if (unclear !== undefined) {
    throw new OperatorRefusal(
      `${loggable(unclear.user)} has the handle of a guest account and may or may not be that guest, so ${loggable(groupId)} may have a member with a full account: add a member and name that one the owner instead`,
    );
  }
  return group;
}
