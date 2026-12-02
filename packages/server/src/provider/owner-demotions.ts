/**
 * The demotion of the members with role `owner` beside a group's owner (spec §5.7
 * "The group's owner"): each once, to `guest` when this provider's own records show
 * it to be, or to have been, its own guest account, and to `admin` otherwise,
 * including when they do not classify it. Migration 0055 recorded who is due
 * (`group_members.owner_demotion`); this is run on each boot, after the migrations,
 * until nobody is. The settlement of a disputed ownership (`ownership-settlement.ts`)
 * does the same for its group: it records who is due and demotes them at once.
 *  - Each member is judged alone (`guestJudge`): under the authority of now, or
 *    under the one the provider had when it created the guest, as far as it
 *    recorded that.
 *    Nobody keeps role `owner` because the records cannot tell. A guest is also
 *    demoted before its claim or merge (`demoteGuestBesideOwner`), by the same
 *    records, as a claimed or merged account is no guest any more.
 *  - A disputed group is never touched, nor the user in the `owner` field.
 *  - The demotions and their record commit together, before the log names them.
 * `member.updated` goes to live connections: whoever runs a settlement sends it,
 * and on boot, before the server listens, there are none. Invites, nicknames and
 * `joined_at` stay; the trigger of 0053 dates the entry in the member's group list.
 */
import type { Db } from "../db/index.ts";
import { guestJudge } from "../db/migrations/guest-homes.ts";
import { loggable, loggableFailure } from "../lib/loggable.ts";

interface Due {
  /** A rowid: a stored name need not survive being read and bound again. */
  member: number;
  groupId: string;
  user: string;
  /** This member's handle, when a guest account has it too. */
  guest: string | null;
}

/** A member demoted from role `owner`, and to what. */
export interface OwnerDemotion {
  readonly groupId: string;
  readonly user: string;
  readonly role: "admin" | "guest";
}

/**
 * Demotes every member who is due, in one transaction. `current` is the authority
 * this provider has now (`config.domain`, canonical; the localhost fallback too).
 */
export function demoteFurtherOwners(db: Db, current: string): OwnerDemotion[] {
  return demoteDue(db, current, null);
}

/** {@link demoteFurtherOwners} for the group with rowid `group` only; `null`: for all. */
export function demoteDue(db: Db, current: string, group: number | null): OwnerDemotion[] {
  const { sqlite } = db;
  return sqlite.transaction((): OwnerDemotion[] => {
    // Whoever lost the role meanwhile (by the owner, or a claim) is no longer due.
    sqlite.exec(
      "UPDATE group_members SET owner_demotion = NULL WHERE owner_demotion = 'due' AND role <> 'owner'",
    );
    const due = sqlite
      .query<Due, [number | null]>(
        `SELECT m.rowid AS member, m.group_id AS groupId, m.user, u.handle AS guest
           FROM group_members m
           JOIN groups g ON g.id = m.group_id
           JOIN group_members s ON s.group_id = g.id AND s.user = g.owner AND s.role = 'owner'
           LEFT JOIN users u
             ON u.guest = 1 AND u.handle = substr(m.user, 1, instr(m.user, '@') - 1)
          WHERE m.owner_demotion = 'due' AND m.user <> g.owner
            AND (?1 IS NULL OR g.rowid = ?1)
          ORDER BY m.group_id, m.user`,
      )
      .all(group);
    if (due.length === 0) return [];

    const judge = guestJudge(sqlite, current);
    const demote = sqlite.prepare(
      "UPDATE group_members SET role = ?, owner_demotion = 'done' WHERE rowid = ?",
    );
    return due.map(({ member, groupId, user, guest }): OwnerDemotion => {
      const role = guest !== null && judge(guest, user) === "guest" ? "guest" : "admin";
      demote.run(role, member);
      return { groupId, user, role };
    });
  })();
}

/**
 * The boot step: demotes, and logs every demotion. A failure, which changed
 * nothing, does not keep the server from starting: everyone is still due, and the
 * next boot tries again.
 */
export function settleFurtherOwners(db: Db, current: string): void {
  let demoted: OwnerDemotion[];
  try {
    demoted = demoteFurtherOwners(db, current);
  } catch (err) {
    console.warn(
      `[server]   ⚠ the demotion of further owners of groups failed; nobody was demoted, and the next boot tries again: ${loggableFailure(err)}`,
    );
    return;
  }
  if (demoted.length === 0) return;
  console.log(
    [
      `[server] demoted ${demoted.length} further owner(s) of groups, which have one owner:`,
      ...demoted.map(
        ({ groupId, user, role }) =>
          `[server]   ${loggable(groupId)}: ${loggable(user)} is now ${role}`,
      ),
    ].join("\n"),
  );
}
