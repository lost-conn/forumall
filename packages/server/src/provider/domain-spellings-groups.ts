/** Memberships and group owners stored under another spelling of DOMAIN (`domain-spellings.ts`). */
import type { Database } from "bun:sqlite";

import { loggable } from "../lib/loggable.ts";
import { RESPELL, hasColumn, respelled } from "./domain-spellings-columns.ts";
import { SETTLED_SQL } from "./group-ownership.ts";
import { grantsOf } from "./permissions.ts";

interface MemberRow {
  readonly groupId: string;
  readonly user: string;
  readonly actor: string;
  readonly role: string;
  readonly joinedAt: number;
  readonly name: string | null;
  readonly due: string | null;
  readonly owner: string | null;
  readonly permissions: string | null;
}

/** The ids of the groups whose owner is not disputed (§5.7). */
function settledGroups(sqlite: Database): Set<string> {
  const rows = sqlite
    .query<{ id: string }, []>(`SELECT g.id FROM groups AS g WHERE ${SETTLED_SQL}`)
    .all();
  return new Set(rows.map(({ id }) => id));
}

/** The permissions of `role` in a group whose permission map is `json`. */
function grants(role: string, json: string | null): Set<string> {
  let permissions: Record<string, readonly string[] | undefined> = {};
  try {
    const value: unknown = json === null ? {} : JSON.parse(json);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      permissions = value as typeof permissions;
    }
  } catch {
    // An unreadable map grants nothing to anyone.
  }
  return grantsOf(role, { permissions });
}

/**
 * Of the roles of several memberships of one user, none canonical: the one that
 * holds no permission another lacks, so that no spelling gives the user more than
 * any of them had. `undefined` when there is none (each holds one the other does
 * not): the rows are then kept as they are.
 */
function leastRole(rows: readonly MemberRow[], permissions: string | null): string | undefined {
  const held = rows.map((r) => ({ role: r.role, grants: grants(r.role, permissions) }));
  return held.find(({ grants: mine }) =>
    held.every(({ grants: theirs }) => [...mine].every((p) => theirs.has(p))),
  )?.role;
}

/**
 * Rewrites the `owner` of groups and the memberships. Where a user has several
 * memberships of a group, one stays:
 *  - with a canonical one, that one, with its role: it is the one that has counted;
 *  - otherwise the first to join (then by spelling), with the role that holds no
 *    permission another of them lacks; when none does, all are left as they are,
 *    and reported.
 * The one that stays takes the earliest `joined_at` (a guest's first membership
 * shows where its account is from, `migrations/guest-homes.ts`), the nickname of
 * the first to join that has one, if it has none, and role `owner` where the
 * group's `owner` field names that user and one of them held it: the user is then
 * the owner (§5.7), not one to be demoted.
 *
 * A disputed ownership can be settled by that alone, in a group where nobody was
 * due for a demotion while it was disputed. The other holders of role `owner` are
 * due from then on, as when the operator settles one
 * (`provider/ownership-settlement.ts`). Before migration 0055, which marks them
 * itself, there is nothing to mark. Returns the memberships kept, as text.
 */
export function respellMemberships(sqlite: Database): string[] {
  const marks = hasColumn(sqlite, "group_members", "owner_demotion");
  const before = settledGroups(sqlite);
  sqlite.exec(
    `UPDATE groups SET owner = ${respelled("owner")} WHERE owner IN (SELECT stored FROM ${RESPELL})`,
  );

  // Every membership of a user who has one under a spelling, canonical ones included.
  const rows = sqlite
    .query<MemberRow, []>(
      `SELECT m.group_id AS groupId, m.user, ${respelled("m.user")} AS actor, m.role,
              m.joined_at AS joinedAt, m.display_name_override AS name,
              ${marks ? "m.owner_demotion" : "NULL"} AS due, g.owner, g.permissions
         FROM group_members AS m LEFT JOIN groups AS g ON g.id = m.group_id
        WHERE m.user IN (SELECT stored FROM ${RESPELL})
           OR (m.user IN (SELECT actor FROM ${RESPELL}) AND EXISTS (
                SELECT 1 FROM group_members AS o JOIN ${RESPELL} AS r ON r.stored = o.user
                 WHERE o.group_id = m.group_id AND r.actor = m.user))
        ORDER BY m.group_id, actor, m.user = actor DESC, m.joined_at, m.user`,
    )
    .all();
  const sets = new Map<string, MemberRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.groupId, row.actor]);
    sets.set(key, [...(sets.get(key) ?? []), row]);
  }

  const remove = sqlite.prepare<null, [string, string]>(
    "DELETE FROM group_members WHERE group_id = ? AND user = ?",
  );
  const write = sqlite.prepare<null, [string, string, string, number, string | null, string]>(
    `UPDATE group_members SET user = ?2, role = ?3, joined_at = ?4, display_name_override = ?5
      WHERE group_id = ?1 AND user = ?6`,
  );
  const clearMark = marks
    ? sqlite.prepare<null, [string, string]>(
        "UPDATE group_members SET owner_demotion = NULL WHERE group_id = ? AND user = ?",
      )
    : undefined;
  const kept: string[] = [];
  for (const set of sets.values()) {
    const [first] = set;
    if (first === undefined) continue;
    const canonical = first.user === first.actor;
    const owns = first.owner === first.actor && set.some((r) => r.role === "owner");
    const role = owns ? "owner" : canonical ? first.role : leastRole(set, first.permissions);
    if (role === undefined) {
      kept.push(
        `${set.map((r) => `${loggable(r.user)} (${loggable(r.role)})`).join(", ")} in group ${loggable(first.groupId)}: roles that cannot be ordered`,
      );
      continue;
    }
    for (const other of set.slice(1)) remove.run(other.groupId, other.user);
    const joinedAt = Math.min(...set.map((r) => r.joinedAt));
    const name = first.name ?? set.find((r) => r.name !== null)?.name ?? null;
    write.run(first.groupId, first.actor, role, joinedAt, name, first.user);
    if (owns) clearMark?.run(first.groupId, first.actor);
  }

  if (marks) {
    const due = sqlite.prepare<null, [string]>(
      `UPDATE group_members SET owner_demotion = 'due'
        WHERE group_id = ?1 AND role = 'owner'
          AND user <> (SELECT owner FROM groups WHERE id = ?1)`,
    );
    for (const id of settledGroups(sqlite)) if (!before.has(id)) due.run(id);
  }
  return kept;
}
