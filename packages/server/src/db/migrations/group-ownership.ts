/** Migrations of a group's ownership (§5.7 "The group's owner"). */
import { loggable } from "../../lib/loggable.ts";
import type { Migration } from "../migration-types.ts";
import { localGuests } from "./guest-homes.ts";

/** How many demoted members the log names. */
const MAX_LOGGED_MEMBERS = 50;

export const m0055GroupOwnersDemoted: Migration = {
  // The user in a group's `owner` field is its only owner. When that member holds
  // role `owner`, every other member with it (from an `owner` invite, before those
  // were refused) is demoted to `admin`, a guest account of this provider to
  // `guest` (§4.8). When the field's user does not hold the role the ownership is
  // disputed and nobody is touched: the rows do not show who the owner is
  // (`provider/group-ownership-report.ts`).
  //  - Once: the ledger row commits with the demotions, and nothing gives the role
  //    to a further member afterwards.
  //  - Members are addressed by rowid: a stored name need not survive being read
  //    and bound again.
  //  - It DEFERS, demoting nobody, while it cannot be told whether a member is this
  //    provider's guest ({@link localGuests}). Until then only the field's user may
  //    transfer or delete the group, and a guest is demoted before its claim or
  //    merge (`provider/group-ownership.ts`).
  // `member.updated` goes to live connections, and there are none before the
  // server listens. Invites, nicknames and `joined_at` stay; the trigger of 0053
  // dates the entry in the member's group list.
  id: "0055_group_owners_demoted",
  independent: true,
  up: (sqlite, { domain, log = console.log }) => {
    const others = sqlite
      .query<{ member: number; groupId: string; user: string; guest: string | null }, []>(
        `SELECT m.rowid AS member, m.group_id AS groupId, m.user, u.handle AS guest
           FROM group_members m
           JOIN groups g ON g.id = m.group_id
           JOIN group_members s ON s.group_id = g.id AND s.user = g.owner AND s.role = 'owner'
           LEFT JOIN users u
             ON u.guest = 1 AND u.handle = substr(m.user, 1, instr(m.user, '@') - 1)
          WHERE m.role = 'owner' AND m.user <> g.owner
          ORDER BY m.group_id, m.user`,
      )
      .all();
    if (others.length === 0) return;

    const namesakes = others.flatMap((m) => (m.guest === null ? [] : [{ ...m, handle: m.guest }]));
    const guests = new Set(
      localGuests(sqlite, domain, namesakes, "no further owner of a group is demoted").map(
        (m) => m.member,
      ),
    );
    const demote = sqlite.prepare("UPDATE group_members SET role = ? WHERE rowid = ?");
    log(`[migrate] demoted ${others.length} further owner(s) of groups, which have one owner:`);
    for (const [i, { member, groupId, user }] of others.entries()) {
      const role = guests.has(member) ? "guest" : "admin";
      demote.run(role, member);
      if (i < MAX_LOGGED_MEMBERS) {
        log(`[migrate]   ${loggable(groupId)}: ${loggable(user)} is now ${role}`);
      }
    }
    const unnamed = others.length - MAX_LOGGED_MEMBERS;
    if (unnamed > 0) log(`[migrate]   and ${unnamed} more`);
  },
};
