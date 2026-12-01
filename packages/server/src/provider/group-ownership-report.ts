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

/**
 * How many characters of the log a stored value may take. A canonical actor fits
 * whole: at most 32 of handle, 253 of host name, 6 of port and the `@`.
 */
const MAX_LOGGED = 320;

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
 * Stored values are escaped and cut (`loggable`).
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
    const named = candidates.all(id, owner, MAX_CANDIDATES).map((m) => loggable(m.user));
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
 * A stored value as the log may show it. Names from before actors were checked
 * for their canonical spelling can hold anything, so every character but visible
 * ASCII becomes `\u{hex}`: control and C1 characters, bidi marks, line separators,
 * and spaces (with which a name could pass for the rest of its line). So does the
 * backslash, to keep escapes unambiguous. What exceeds `MAX_LOGGED` is cut.
 */
function loggable(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const visible = code > 0x20 && code < 0x7f && char !== "\\";
    const next = visible ? char : `\\u{${code.toString(16)}}`;
    if (out.length + next.length > MAX_LOGGED) return `${out}... [cut: ${text.length} characters]`;
    out += next;
  }
  return out;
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

/** The error's message, word by word as `loggable`: it can quote the database. */
function failure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, MAX_LOGGED).split(" ").map(loggable).join(" ");
}
