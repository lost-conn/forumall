/** Memberships and group owners stored under another spelling of DOMAIN (`domain-spellings.ts`). */
import type { Database } from "bun:sqlite";

import type { Respelling } from "./domain-spellings.ts";
import { SETTLED_SQL } from "./group-ownership.ts";

interface MemberRow {
  readonly group_id: string;
  readonly role: string;
}

/** The ids of the groups whose owner is not disputed (§5.7). */
function settledGroups(sqlite: Database): Set<string> {
  const rows = sqlite
    .query<{ id: string }, []>(`SELECT g.id FROM groups AS g WHERE ${SETTLED_SQL}`)
    .all();
  return new Set(rows.map(({ id }) => id));
}

/**
 * Rewrites the `owner` of groups and the memberships. Where a user has two
 * memberships of a group, the canonical one stays, with its role: it is the one
 * that has counted. The other gives it the earlier `joined_at` (a guest's first
 * membership shows where its account is from, `migrations/guest-homes.ts`) and a
 * nickname, if it has none, and role `owner` where the group's `owner` field names
 * that user, who is then the owner (§5.7) and not one to be demoted.
 *
 * A disputed ownership can be settled by that alone, in a group where nobody was
 * due for a demotion while it was disputed. The other holders of role `owner` are
 * due from then on, as when the operator settles one
 * (`provider/ownership-settlement.ts`).
 */
export function respellMemberships(sqlite: Database, found: readonly Respelling[]): void {
  const before = settledGroups(sqlite);

  const own = sqlite.prepare<null, [string, string]>(
    "UPDATE groups SET owner = ?2 WHERE owner = ?1",
  );
  for (const { stored, actor } of found) own.run(stored, actor);

  const memberships = sqlite.prepare<MemberRow, [string]>(
    "SELECT group_id, role FROM group_members WHERE user = ? ORDER BY joined_at, group_id",
  );
  const same = sqlite.prepare<MemberRow, [string, string]>(
    "SELECT group_id, role FROM group_members WHERE group_id = ? AND user = ?",
  );
  const rename = sqlite.prepare<null, [string, string, string]>(
    "UPDATE group_members SET user = ?3 WHERE group_id = ?1 AND user = ?2",
  );
  const fold = sqlite.prepare<null, [string, string, string]>(
    `UPDATE group_members
        SET joined_at = min(group_members.joined_at, o.joined_at),
            display_name_override = coalesce(display_name_override, o.name)
       FROM (SELECT joined_at, display_name_override AS name FROM group_members
              WHERE group_id = ?1 AND user = ?2) AS o
      WHERE group_id = ?1 AND user = ?3`,
  );
  const makeOwner = sqlite.prepare<null, [string, string]>(
    `UPDATE group_members SET role = 'owner', owner_demotion = NULL
      WHERE group_id = ?1 AND user = ?2
        AND EXISTS (SELECT 1 FROM groups WHERE id = ?1 AND owner = ?2)`,
  );
  const remove = sqlite.prepare<null, [string, string]>(
    "DELETE FROM group_members WHERE group_id = ? AND user = ?",
  );
  for (const { stored, actor } of found) {
    for (const { group_id, role } of memberships.all(stored)) {
      const canonical = same.get(group_id, actor);
      if (canonical === null) {
        rename.run(group_id, stored, actor);
        continue;
      }
      fold.run(group_id, stored, actor);
      if (role === "owner" || canonical.role === "owner") makeOwner.run(group_id, actor);
      remove.run(group_id, stored);
    }
  }

  const due = sqlite.prepare<null, [string]>(
    `UPDATE group_members SET owner_demotion = 'due'
      WHERE group_id = ?1 AND role = 'owner'
        AND user <> (SELECT owner FROM groups WHERE id = ?1)`,
  );
  for (const id of settledGroups(sqlite)) if (!before.has(id)) due.run(id);
}
