/**
 * Telling this provider's guests from remote members of the same handle, for the
 * data migrations that change guests' roles (0050, 0055).
 */
import type { Database } from "bun:sqlite";
import { canonicalAuthority } from "@forumall/shared";

import { loggable } from "../../lib/loggable.ts";
import { MigrationDeferred } from "../migration-types.ts";

/**
 * Those of `members`, each with the handle of a guest account, that are that
 * guest: the rest are remote namesakes. DOMAIN alone does not tell, as it may be
 * mistyped, so the authority this provider had when it created its guests must
 * prove it. Throws {@link MigrationDeferred} when there is a member to judge and
 * that cannot be told:
 *  - no domain is configured, or any provable home is not that domain;
 *  - a guest to judge has no provable home and either no other guest proves the
 *    domain or the member is under another authority.
 * `meanwhile` says, in the reason, what stays as it is until then.
 */
export function localGuests<T extends { readonly user: string; readonly handle: string }>(
  sqlite: Database,
  domain: string | undefined,
  members: readonly T[],
  meanwhile: string,
): T[] {
  if (members.length === 0) return [];
  if (domain === undefined) {
    throw new MigrationDeferred(
      `DOMAIN is not configured, so guest accounts cannot be told from remote members. Set DOMAIN to this provider's public hostname; ${meanwhile} meanwhile`,
    );
  }
  const homes = guestHomes(sqlite);
  const otherHome = [...homes.values()].find((home) => home !== domain);
  if (otherHome !== undefined) {
    throw new MigrationDeferred(
      `a guest account was created under "${loggable(otherHome)}", not "${domain}"; ${meanwhile} until DOMAIN is corrected`,
    );
  }
  const isLocal = ({ user }: { readonly user: string }) => authorityOf(user) === domain;
  const unproven = members.find((m) => !homes.has(m.handle) && (homes.size === 0 || !isLocal(m)));
  if (unproven !== undefined) {
    throw new MigrationDeferred(
      `the data does not show whether ${loggable(unproven.user)} is this provider's guest or a remote member; ${meanwhile} meanwhile`,
    );
  }
  return members.filter(isLocal);
}

function authorityOf(actor: string): string | null {
  return canonicalAuthority(actor.slice(actor.indexOf("@") + 1));
}

/**
 * The authority this provider had when it created each guest, by handle. A
 * guest's account and its membership of the group it is bound to are written in
 * one request, so a membership of that group which began within a second of the
 * account names the actor it was created as. (A remote namesake cannot join so
 * early except on purpose.) A guest with no such membership left, or with two
 * under different authorities, is absent.
 */
function guestHomes(sqlite: Database): Map<string, string> {
  const rows = sqlite
    .query<{ handle: string; user: string }, []>(
      `SELECT u.handle, m.user FROM users u
         JOIN group_members m ON m.group_id = u.guest_group_id
          AND substr(m.user, 1, instr(m.user, '@') - 1) = u.handle
        WHERE u.guest = 1 AND m.joined_at BETWEEN u.created_at AND u.created_at + 1000`,
    )
    .all();
  const authorities = new Map<string, Set<string | null>>();
  for (const { handle, user } of rows) {
    const seen = authorities.get(handle) ?? new Set();
    authorities.set(handle, seen.add(authorityOf(user)));
  }
  const homes = new Map<string, string>();
  for (const [handle, [home, ...others]] of authorities) {
    if (home != null && others.length === 0) homes.set(handle, home);
  }
  return homes;
}
