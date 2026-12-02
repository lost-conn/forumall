/**
 * Telling this provider's guests from remote members of the same handle: all or
 * none for migration 0050 ({@link localGuests}), one by one for the demotion of
 * further owners ({@link guestJudge}, `provider/owner-demotions.ts`, and before a
 * guest's claim or merge, {@link recordedGuestHome}).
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
      `the stored guest accounts are not all shown to have been created under "${domain}", as when this provider had another DOMAIN or a remote member took a guest's handle. Change DOMAIN only if it is not this provider's public hostname; ${meanwhile} meanwhile`,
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

/**
 * The authority this provider had when it created each guest, by handle. A guest
 * without a founding membership, or with two under different authorities, is
 * absent.
 */
function guestHomes(sqlite: Database): Map<string, string> {
  const homes = new Map<string, string>();
  for (const [handle, [home, ...others]] of foundingAuthorities(sqlite, null)) {
    if (home != null && others.length === 0) homes.set(handle, home);
  }
  return homes;
}

/** Whether a member with the handle of a guest account is that guest. */
export type GuestVerdict = "guest" | "other";

/**
 * Judges members one by one, each by the handle that a guest account has too: do
 * this provider's own records show it to be that guest (spec §5.7 "The group's
 * owner")? `current` is the authority this provider has now (`config.domain` in
 * canonical form, the localhost fallback included).
 *  - A member under `current` is the guest: whoever it was when the row was
 *    stored, that actor is now the guest account, which signs as it. (Whether
 *    DOMAIN is mistyped does not matter here: a remote user under it can no longer
 *    act as that member.)
 *  - A member under another authority is the guest when that is the guest's
 *    {@link recordedGuestHome}: its membership was written when the guest was
 *    created, under the DOMAIN of that time.
 *  - No other member is shown to be the guest: a remote namesake, or one the
 *    records do not classify, such as a member under a former DOMAIN that was not
 *    recorded, or whose guest's founding membership is gone.
 */
export function guestJudge(
  sqlite: Database,
  current: string,
): (handle: string, user: string) => GuestVerdict {
  const founding = foundingAuthorities(sqlite, null);
  const recorded = recordedAuthorities(sqlite);
  return (handle, user) => {
    const authority = authorityOf(user);
    if (authority === current) return "guest";
    const home = homeAmong(founding.get(handle), recorded);
    return home !== null && authority === home ? "guest" : "other";
  };
}

/**
 * The authority under which this provider created the guest `handle`, as its own
 * records show it: the one authority, among those of the guest's founding
 * memberships, that this provider is recorded to have had
 * ({@link recordedAuthorities}). `null` when there is none, or more than one: a
 * former DOMAIN may be another provider's by now, and a user of it may have joined
 * right after the guest on purpose. A founding membership under an authority this
 * provider never had proves nothing (anyone can make one) and leaves the home to
 * the others.
 */
export function recordedGuestHome(sqlite: Database, handle: string): string | null {
  return homeAmong(foundingAuthorities(sqlite, handle).get(handle), recordedAuthorities(sqlite));
}

function homeAmong(
  founding: ReadonlySet<string | null> | undefined,
  recorded: ReadonlySet<string>,
): string | null {
  const own = [...(founding ?? [])].filter((a): a is string => a !== null && recorded.has(a));
  const [home, ...others] = own;
  return home !== undefined && others.length === 0 ? home : null;
}

/**
 * Every authority this provider is recorded to have had, in canonical form: each
 * DOMAIN it ran under (the localhost fallback included) and each MEDIA_ORIGIN, as
 * `migrate` records them in `media_authorities` and never forgets them. A DOMAIN is
 * recorded only from the version that began doing so (migration 0049) on.
 *
 * The media origins only widen the set, harmlessly: no guest was ever created under
 * one (an actor is always under DOMAIN), so no guest's founding membership is under
 * it unless someone else made it, and a founding membership under any recorded
 * authority beside the guest's own leaves the guest without a home
 * ({@link recordedGuestHome}), never with a wrong one.
 */
function recordedAuthorities(sqlite: Database): Set<string> {
  const rows = sqlite
    .query<{ authority: string }, []>("SELECT authority FROM media_authorities")
    .all();
  return new Set(rows.map(({ authority }) => canonicalAuthority(authority)));
}

function authorityOf(actor: string): string | null {
  return canonicalAuthority(actor.slice(actor.indexOf("@") + 1));
}

/**
 * The authorities of each guest's founding memberships, by handle (null: none that
 * is valid); of the guest `handle` only, unless that is null. A guest's account and
 * its membership of the group it is bound to are written in one request, so a
 * membership of that group which began within a second of the account names the
 * actor it was created as. (A remote namesake cannot join so early except on
 * purpose.) The guest's own can be gone since. A claimed or merged guest is no
 * guest account any more, so nothing shows a membership to be its.
 */
function foundingAuthorities(
  sqlite: Database,
  handle: string | null,
): Map<string, Set<string | null>> {
  const rows = sqlite
    .query<{ handle: string; user: string }, [string | null]>(
      `SELECT u.handle, m.user FROM users u
         JOIN group_members m ON m.group_id = u.guest_group_id
          AND substr(m.user, 1, instr(m.user, '@') - 1) = u.handle
        WHERE u.guest = 1 AND m.joined_at BETWEEN u.created_at AND u.created_at + 1000
          AND (?1 IS NULL OR u.handle = ?1)`,
    )
    .all(handle);
  const authorities = new Map<string, Set<string | null>>();
  for (const { handle, user } of rows) {
    const seen = authorities.get(handle) ?? new Set();
    authorities.set(handle, seen.add(authorityOf(user)));
  }
  return authorities;
}
