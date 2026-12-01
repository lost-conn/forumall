/**
 * The boot-time report of groups whose stored ownership does not match (§5.7):
 * a group has one owner, the member `groups.owner` names, holding role `owner`,
 * and no other member holds that role. It reads only. Old databases differ:
 *  - an ownership transfer did not update `groups.owner`;
 *  - an invite could grant `owner` before its role was checked;
 *  - merging a guest owner into an existing member moves `groups.owner` but
 *    drops the role.
 *
 * Nothing is repaired, because the rows do not tell who the owner is:
 *  - A sole `owner` membership does not show a transfer by the stored owner. The
 *    holder of a redeemed `owner` invite could transfer too, which demoted every
 *    other owner, and revoking the invite deleted its row: the members and join
 *    times left are those of a genuine transfer. So are those left when a guest
 *    owner was merged, the merged account left and an `owner` invite was redeemed.
 *  - A stored owner who joined after the group's creation may be a merged guest
 *    owner's account, or a former owner who transferred, left and rejoined.
 *  - A stored owner who holds role `owner` beside others may be a former owner
 *    who transferred, left and came back through an `owner` invite.
 * It is a check at boot and not a migration: a migration runs once, and the
 * report is due until the operator has settled the group (README, "Groups whose
 * owner is unsettled").
 */
import type { Db } from "../db/index.ts";

/** How many groups, and how many members of each, a report names. */
const MAX_GROUPS = 20;
const MAX_CANDIDATES = 5;

interface Mismatch {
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
 */
export function groupOwnershipReport(db: Db): string[] {
  const groups = db.sqlite
    .query<Mismatch, [number]>(
      `SELECT g.id, g.owner, s.role AS ownerRole,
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

  const candidates = db.sqlite.query<{ user: string }, [string, string, number]>(
    `SELECT user FROM group_members
      WHERE group_id = ? AND role = 'owner' AND user <> ? ORDER BY user LIMIT ?`,
  );
  const lines = groups.map(({ id, owner, ownerRole, others }) => {
    const named = candidates.all(id, owner, MAX_CANDIDATES).map((m) => m.user);
    if (others > named.length) named.push(`and ${others - named.length} more`);
    return `${id}: owner ${owner} (${standing(ownerRole)}); other members with role owner: ${named.join(", ") || "none"}`;
  });
  if (total > lines.length) lines.push(`and ${total - lines.length} more group(s)`);
  return [`${total} group(s) have ownership data that does not match`, ...lines];
}

function standing(role: string | null): string {
  if (role === null) return "not a member";
  return role === "owner" ? "has role owner" : "member without role owner";
}
