/**
 * Telling this provider's guests from remote members of the same handle: all or
 * none for migration 0050 ({@link localGuests}), one by one for the demotion of
 * further owners ({@link guestJudge}, `provider/owner-demotions.ts`).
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
  for (const [handle, [home, ...others]] of foundingAuthorities(sqlite)) {
    if (home != null && others.length === 0) homes.set(handle, home);
  }
  return homes;
}

/** Whether a member is this provider's guest; a text when that cannot be told. */
export type GuestVerdict = "guest" | "remote" | { readonly unknown: string };

/**
 * Judges members one by one, each by the handle that a guest account has too: is
 * it that guest, or a remote namesake? `domain` counts only once the founding
 * membership of any guest shows it.
 *  - A member under that domain is the guest: nobody else can be that actor.
 *  - Another is remote when its guest was itself created under the domain, or when
 *    no guest has a founding membership under the member's authority.
 *  - The rest may be guests from before this provider was renamed, or namesakes
 *    who joined right after the guest on purpose: unknown.
 * A founding membership under another authority proves nothing (anyone can make
 * one), so it is neither taken for this provider's nor suggested as its DOMAIN; it
 * only leaves unknown the members under that same authority.
 */
export function guestJudge(
  sqlite: Database,
  domain: string | undefined,
): (handle: string, user: string) => GuestVerdict {
  if (domain === undefined) return () => ({ unknown: "DOMAIN is not configured" });
  const founding = foundingAuthorities(sqlite);
  const anyGuest = new Set([...founding.values()].flatMap((authorities) => [...authorities]));
  if (!anyGuest.has(domain)) {
    return () => ({ unknown: `no stored guest is shown to have been created under ${domain}` });
  }
  return (handle, user) => {
    const authority = authorityOf(user);
    if (authority === domain) return "guest";
    const own = founding.get(handle);
    if (own?.has(domain) && !own.has(authority)) return "remote";
    if (!anyGuest.has(authority)) return "remote";
    return { unknown: "a member under its authority joined when a guest was created" };
  };
}

function authorityOf(actor: string): string | null {
  return canonicalAuthority(actor.slice(actor.indexOf("@") + 1));
}

/**
 * The authorities of each guest's founding memberships, by handle (null: none that
 * is valid). A guest's account and its membership of the group it is bound to are
 * written in one request, so a membership of that group which began within a
 * second of the account names the actor it was created as. (A remote namesake
 * cannot join so early except on purpose.) The guest's own can be gone since.
 */
function foundingAuthorities(sqlite: Database): Map<string, Set<string | null>> {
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
  return authorities;
}
