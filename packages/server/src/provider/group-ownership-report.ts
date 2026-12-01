/**
 * The boot-time report of groups whose stored ownership does not match (§5.7):
 * a group has one owner, the member `groups.owner` names, holding role `owner`,
 * and no other member holds that role. It reads only. Old databases differ:
 *  - an ownership transfer did not update `groups.owner`;
 *  - an invite could grant `owner` before its role was checked;
 *  - merging a guest owner into an existing member moved `groups.owner` but
 *    dropped the role.
 *
 * A stored owner who holds role `owner` beside others is the owner (§5.7), and
 * migration 0055 demotes the others: such a group is reported only while that
 * migration is deferred. The ownership of any other group here is disputed
 * (`group-ownership.ts`). Nothing is repaired, because its rows do not tell who
 * the owner is:
 *  - A sole `owner` membership does not show a transfer by the stored owner. The
 *    holder of a redeemed `owner` invite could transfer too, which demoted every
 *    other owner, and revoking the invite deleted its row: the members and join
 *    times left are those of a genuine transfer. So are those left when a guest
 *    owner was merged, the merged account left and an `owner` invite was redeemed.
 *  - A stored owner who joined after the group's creation may be a merged guest
 *    owner's account, or a former owner who transferred, left and rejoined.
 *  - That the stored owner is a guest shows nothing more: one who no longer holds
 *    role `owner` may have lost it without transferring the group. (One who still
 *    holds it is the owner, like anyone else.)
 * It is a check at boot and not a migration: a migration runs once, and the
 * report is due until the operator has settled the group (README, "Groups whose
 * owner is unsettled").
 */
import type { Db } from "../db/index.ts";
import { loggable } from "../lib/loggable.ts";

/** How many groups, and how many members of each, a report names. */
const MAX_GROUPS = 20;
const MAX_CANDIDATES = 5;

interface Mismatch {
  rowid: number;
  id: string;
  owner: string;
  /** The stored owner's role in the group; null when not a member. */
  ownerRole: string | null;
  /** How many other members hold role `owner`. */
  others: number;
  /** How many groups do not match, those past the limit included. */
  total: number;
}

/**
 * Compact log lines naming the groups whose ownership does not match: first how
 * many there are, then for each its id, its stored owner and what that user is
 * there, and the other members with role `owner`. Empty when all groups match.
 * Stored values are escaped and cut (`loggable`).
 */
export function groupOwnershipReport(db: Db): string[] {
  const groups = db.sqlite
    .query<Mismatch, [number]>(
      `SELECT g.rowid, g.id, g.owner, s.role AS ownerRole,
              COUNT(o.user) AS others, COUNT(*) OVER () AS total
         FROM groups g
         LEFT JOIN group_members s ON s.group_id = g.id AND s.user = g.owner
         LEFT JOIN group_members o ON o.group_id = g.id AND o.role = 'owner' AND o.user <> g.owner
        GROUP BY g.id
       HAVING s.role IS NOT 'owner' OR COUNT(o.user) > 0
        ORDER BY g.id LIMIT ?`,
    )
    .all(MAX_GROUPS);
  const total = groups[0]?.total;
  if (total === undefined) return [];

  // By rowid: an id or owner that is not valid UTF-8 matches nothing once bound.
  const candidates = db.sqlite.query<{ user: string }, [number, number]>(
    `SELECT m.user FROM groups g
       JOIN group_members m ON m.group_id = g.id AND m.role = 'owner' AND m.user <> g.owner
      WHERE g.rowid = ? ORDER BY m.user LIMIT ?`,
  );
  const lines = groups.map(({ rowid, id, owner, ownerRole, others }) => {
    const named = candidates.all(rowid, MAX_CANDIDATES).map((m) => loggable(m.user));
    if (others > named.length) named.push(`and ${others - named.length} more`);
    return `${loggable(id)}: owner ${loggable(owner)} (${standing(ownerRole)}); other members with role owner: ${named.join(", ") || "none"}`;
  });
  if (total > lines.length) lines.push(`and ${total - lines.length} more group(s)`);
  return [`${total} group(s) have ownership data that does not match`, ...lines];
}

function standing(role: string | null): string {
  if (role === null) return "not a member";
  return role === "owner" ? "has role owner" : "member without role owner";
}

/**
 * Logs the report on boot, when there is one. It is a diagnostic and must never
 * keep the server from starting: a report that fails is logged as such.
 */
export function warnOfUnsettledGroups(db: Db): void {
  try {
    const [summary, ...groups] = groupOwnershipReport(db);
    if (summary === undefined) return;
    console.warn(
      [
        `[server]   ⚠ ${summary} (nothing was changed).`,
        '[server]     See "Groups whose owner is unsettled" in README.md.',
        ...groups.map((line) => `[server]     ${line}`),
      ].join("\n"),
    );
  } catch (err) {
    console.warn(
      `[server]   ⚠ the check for groups whose owner is unsettled failed; starting without it: ${failure(err)}`,
    );
  }
}

/** What the log may show of an error, which can quote the database. Never throws. */
function failure(err: unknown): string {
  const message: unknown = err instanceof Error ? err.message : err;
  return typeof message === "string" ? loggable(message, { spaces: true }) : "unknown error";
}
