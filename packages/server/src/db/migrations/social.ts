/**
 * Migrations for contacts, privacy settings, presence and follows. The run order is the
 * `migrations` list in `../migrate.ts`; never edit or rename a shipped one.
 */
import { canonicalAuthority } from "@forumall/shared";

import { type Migration, MigrationDeferred } from "../migration-types.ts";

export const m0015Contacts: Migration = {
  // Contacts (§6.7). A mutually-consented relationship backing the `contacts`
  // visibility tier (§6.1). One row per (owner, user) from the local owner's
  // perspective; `direction` is meaningful while `state` is `pending`. The
  // owner index backs the contact listing (`GET /api/me/contacts`).
  id: "0015_contacts",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS contacts (
        owner      TEXT NOT NULL,
        user       TEXT NOT NULL,
        state      TEXT NOT NULL,
        direction  TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, user)
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_contacts_owner ON contacts (owner);");
  },
};

export const m0017PrivacySettings: Migration = {
  // Privacy settings (§6.6). One row per local user; each `*_visibility`
  // column is a §6.1 `VisibilityPolicy` enum string. `allow_list` / `deny_list`
  // are JSON arrays of actors. A missing row means "use the documented
  // defaults" (resolved in `provider/privacy.ts`), so rows are only written on
  // an explicit `PUT /api/me/privacy`.
  id: "0017_privacy_settings",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS privacy_settings (
        handle                TEXT PRIMARY KEY,
        presence_visibility   TEXT NOT NULL,
        profile_visibility    TEXT NOT NULL,
        membership_visibility TEXT NOT NULL,
        allow_list            TEXT NOT NULL,
        deny_list             TEXT NOT NULL,
        updated_at            INTEGER NOT NULL
      ) STRICT;
    `);
  },
};

export const m0018Presence: Migration = {
  // Presence (§6.4, §7.5). One row per local user holding the EXPLICIT
  // presence the user last set (`online|away|dnd`, never `offline`). The
  // effective `offline` state is derived from WS connection liveness at read
  // time, not stored. `last_seen` is stamped when the user's last live
  // connection drops. A missing row means "explicitly online" (resolved in
  // `provider/presence.ts`), so rows are only written on an explicit set.
  id: "0018_presence",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS presence (
        handle       TEXT PRIMARY KEY,
        availability TEXT NOT NULL DEFAULT 'online',
        status       TEXT,
        last_seen    INTEGER,
        updated_at   INTEGER NOT NULL
      ) STRICT;
    `);
  },
};

export const m0019Follows: Migration = {
  // Follows (§7.6). A follow is a POINTER only: one row per (owner, channel)
  // recording which channels a local user follows. The provider MUST NOT
  // compile or store a feed — there is intentionally no feed table here. The
  // owner index backs the follow listing (`GET /api/me/follows`).
  id: "0019_follows",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS follows (
        owner      TEXT NOT NULL,
        channel    TEXT NOT NULL,
        group_id   TEXT,
        created_at INTEGER NOT NULL,
        metadata   TEXT NOT NULL,
        PRIMARY KEY (owner, channel)
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_follows_owner ON follows (owner);");
  },
};

export const m0046FollowsDropGroupId: Migration = {
  // §7.6: a `Follow`'s `groupId` MUST be derived from the channel and a body
  // `groupId` ignored. The column held the client-supplied value, so it goes;
  // `provider/follows.ts` derives the group whenever a follow is rendered.
  id: "0046_follows_drop_group_id",
  up: (sqlite) => {
    sqlite.exec("ALTER TABLE follows DROP COLUMN group_id;");
  },
};

/**
 * 0047: the spelling to store for a legacy follow `channel` URI under this
 * provider's canonical `domain` (§2.2); `channel` itself when it must stay as
 * it is. Kept here, not imported from `provider/follows.ts`, so the migration's
 * behaviour never changes with the runtime code.
 */
function m0047StoredSpelling(domain: string, channel: string): string {
  // A remote object URI is HTTPS (§2.2): an http:// pointer names no object.
  const m = /^https:\/\/([^/?#]+)([^?#]*)/.exec(channel);
  if (!m || /[@\\]/.test(m[1] ?? "")) return channel;
  let url: URL;
  try {
    url = new URL(channel);
  } catch {
    return channel;
  }
  const authority = canonicalAuthority(url.host);
  if (authority === domain) return channel;
  // An object URI's authority is canonical, with no query or fragment after it.
  return `https://${authority}${m[2] ?? ""}`;
}

export const m0047FollowsCanonicalChannelRefs: Migration = {
  // §2.2 for follows stored before the ref rules were enforced: object URIs are
  // HTTPS with a canonical authority and no query or fragment. Each remote https
  // URI row's `channel` is rewritten to that spelling, the one the runtime
  // stores (`provider/follows.ts` `followKey`).
  // Every other row is LEFT as stored, never deleted: this provider's own URIs,
  // a remote http:// URI, an unparsable one. Own URIs are matched at runtime by
  // the channel they name (`storedKey`) instead: rewriting one to the bare id
  // only if its channel exists would leave a trace of whether a channel hidden
  // from the follow's owner still does (§11.3), and rewriting it unchecked could
  // point it at another channel. So what this does to a row depends on the
  // owner's stored spellings alone, never on the stored channels.
  // Rows that become one follow are folded into the one already stored under
  // that spelling, keeping the earliest `created_at`.
  // Safety: telling local URIs from remote ones needs this provider's
  // authority, so with no configured DOMAIN it DEFERS (independent: nothing
  // later depends on it). A DOMAIN that is configured wrongly does no harm: an
  // own URI taken for a remote one keeps naming the same channel, and a remote
  // one taken for an own one is left. Either is still matched at runtime by the
  // channel it names. Data-only and idempotent; logs what it rewrote, folded
  // and left.
  id: "0047_follows_canonical_channel_refs",
  independent: true,
  up: (sqlite, ctx) => {
    // Bare local ids hold no ':'; every other stored ref was accepted as a URI.
    const legacy = sqlite
      .query<{ owner: string; channel: string; created_at: number }, []>(
        "SELECT owner, channel, created_at FROM follows WHERE instr(channel, ':') > 0 ORDER BY created_at, rowid",
      )
      .all();
    if (legacy.length === 0) return;
    const domain = ctx.domain;
    if (domain === undefined) {
      throw new MigrationDeferred(
        "DOMAIN is not configured, so followed channel URIs cannot be told local from remote. Set DOMAIN to this provider's public hostname (a localhost-only install can ignore this); such follows keep their stored spelling meanwhile",
      );
    }
    const stored = sqlite.prepare<{ one: number }, [string, string]>(
      "SELECT 1 AS one FROM follows WHERE owner = ? AND channel = ?",
    );
    const rename = sqlite.prepare("UPDATE follows SET channel = ? WHERE owner = ? AND channel = ?");
    const keepEarliest = sqlite.prepare(
      "UPDATE follows SET created_at = MIN(created_at, ?) WHERE owner = ? AND channel = ?",
    );
    const remove = sqlite.prepare("DELETE FROM follows WHERE owner = ? AND channel = ?");
    let rewritten = 0;
    let folded = 0;
    let unchanged = 0;
    for (const r of legacy) {
      const spelling = m0047StoredSpelling(domain, r.channel);
      if (spelling === r.channel) {
        unchanged++;
      } else if (stored.get(r.owner, spelling)) {
        keepEarliest.run(r.created_at, r.owner, spelling);
        remove.run(r.owner, r.channel);
        folded++;
      } else {
        rename.run(spelling, r.owner, r.channel);
        rewritten++;
      }
    }
    (ctx.log ?? console.log)(
      `0047: follows — ${rewritten} channel ref(s) rewritten, ${folded} folded into an existing follow, ${unchanged} left as stored`,
    );
  },
};
