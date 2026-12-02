/**
 * The demotion of the members with role `owner` beside a group's owner (spec §5.7
 * "The group's owner"): each once, to `admin`, or to `guest` for a guest account
 * of this provider. Migration 0055 recorded who is due
 * (`group_members.owner_demotion`); this is run on each boot, after the
 * migrations, until nobody is. The settlement of a disputed ownership
 * (`ownership-settlement.ts`) does the same for its group: it records who is due
 * and demotes them at once, and who cannot be judged waits for a later boot.
 *  - Each member is judged alone (`guestJudge`). One who cannot be judged stays as
 *    it is, due, and keeps nobody else from being demoted. Until then its
 *    permissions follow role `owner` (§5.7), but nothing holds it in place: the
 *    owner may remove it or change its role, and it may leave
 *    (`isHeldByOwnership`). A guest is also demoted before its claim or merge
 *    (`demoteGuestBesideOwner`), but only as the actor under the current DOMAIN: a
 *    membership under a former one stays due, and is taken for a remote user's
 *    once no guest account has its handle.
 *  - A disputed group is never touched, nor the user in the `owner` field.
 *  - The demotions and their record commit together, before the log names them.
 * `member.updated` goes to live connections: whoever runs a settlement sends it,
 * and on boot, before the server listens, there are none. Invites, nicknames and `joined_at` stay; the trigger of 0053 dates the
 * entry in the member's group list.
 */
import type { Db } from "../db/index.ts";
import { guestJudge } from "../db/migrations/guest-homes.ts";
import { loggable, loggableFailure } from "../lib/loggable.ts";

/** How many of the members who cannot be judged a boot names. */
const MAX_PENDING_NAMED = 20;

interface Due {
  /** A rowid: a stored name need not survive being read and bound again. */
  member: number;
  groupId: string;
  user: string;
  /** This member's handle, when a guest account has it too. */
  guest: string | null;
}

export interface OwnerDemotions {
  readonly demoted: { groupId: string; user: string; role: "admin" | "guest" }[];
  /** Those who cannot be judged yet, and why not. */
  readonly pending: { groupId: string; user: string; why: string }[];
}

/**
 * Demotes the members who are due and can be judged, in one transaction.
 * `domain` is the configured authority (`migrationDomain`), if any.
 */
export function demoteFurtherOwners(db: Db, domain: string | undefined): OwnerDemotions {
  return demoteDue(db, domain, null);
}

/** {@link demoteFurtherOwners} for the group with rowid `group` only; `null`: for all. */
export function demoteDue(
  db: Db,
  domain: string | undefined,
  group: number | null,
): OwnerDemotions {
  const { sqlite } = db;
  return sqlite.transaction((): OwnerDemotions => {
    const result: OwnerDemotions = { demoted: [], pending: [] };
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
    if (due.length === 0) return result;

    const judge = guestJudge(sqlite, domain);
    const demote = sqlite.prepare(
      "UPDATE group_members SET role = ?, owner_demotion = 'done' WHERE rowid = ?",
    );
    for (const { member, groupId, user, guest } of due) {
      const verdict = guest === null ? "remote" : judge(guest, user);
      if (typeof verdict === "object") {
        result.pending.push({ groupId, user, why: verdict.unknown });
        continue;
      }
      const role = verdict === "guest" ? "guest" : "admin";
      demote.run(role, member);
      result.demoted.push({ groupId, user, role });
    }
    return result;
  })();
}

/**
 * The boot step: demotes, and logs every demotion and who could not be judged. A
 * failure, which changed nothing, does not keep the server from starting: everyone
 * is still due, and meanwhile the ownership rules hold as for who waits.
 */
export function settleFurtherOwners(db: Db, domain: string | undefined): void {
  let result: OwnerDemotions;
  try {
    result = demoteFurtherOwners(db, domain);
  } catch (err) {
    console.warn(
      `[server]   ⚠ the demotion of further owners of groups failed; nobody was demoted, and the next boot tries again: ${loggableFailure(err)}`,
    );
    return;
  }
  const { demoted, pending } = result;
  if (demoted.length > 0) {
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
  if (pending.length === 0) return;
  const lines = pending
    .slice(0, MAX_PENDING_NAMED)
    .map(({ groupId, user, why }) => `${loggable(groupId)}: ${loggable(user)} (${why})`);
  const rest = pending.length - lines.length;
  if (rest > 0) lines.push(`and ${rest} more`);
  console.warn(
    [
      `[server]   ⚠ ${pending.length} further owner(s) of groups are not demoted yet: they have the handle of a`,
      "[server]     guest account, and it cannot be told whether they are that guest. Each boot tries",
      "[server]     again. The group's owner can remove them or change their role at any time.",
      ...lines.map((line) => `[server]     ${line}`),
    ].join("\n"),
  );
}
