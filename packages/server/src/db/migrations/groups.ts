/**
 * Migrations for groups, members, channels, join requests, invites, channel permissions and roles. The run order is the
 * `migrations` list in `../migrate.ts`; never edit or rename a shipped one.
 */
import type { Database } from "bun:sqlite";
import { sha256 } from "@noble/hashes/sha2";

import { canonicalAuthority } from "@forumall/shared";
import { type Migration, MigrationDeferred } from "../migration-types.ts";

export const m0005GroupsAndMembers: Migration = {
  id: "0005_groups_and_members",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS groups (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT,
        owner       TEXT NOT NULL,
        join_policy TEXT NOT NULL,
        tier        TEXT NOT NULL,
        permissions TEXT NOT NULL,
        metadata    TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS group_members (
        group_id  TEXT NOT NULL,
        user      TEXT NOT NULL,
        role      TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, user)
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members (user);");
  },
};

export const m0006Channels: Migration = {
  id: "0006_channels",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id         TEXT PRIMARY KEY,
        group_id   TEXT NOT NULL,
        name       TEXT,
        type       TEXT NOT NULL,
        tier       TEXT NOT NULL,
        topic      TEXT,
        tags       TEXT NOT NULL,
        metadata   TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_channels_group_id ON channels (group_id);");
  },
};

export const m0007JoinRequests: Migration = {
  id: "0007_join_requests",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS join_requests (
        id           TEXT PRIMARY KEY,
        group_id     TEXT NOT NULL,
        user         TEXT NOT NULL,
        state        TEXT NOT NULL,
        message      TEXT,
        requested_at INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_join_requests_group_id ON join_requests (group_id);",
    );
  },
};

export const m0009Invites: Migration = {
  id: "0009_invites",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS invites (
        id           TEXT PRIMARY KEY,
        group_id     TEXT NOT NULL,
        token        TEXT NOT NULL UNIQUE,
        channel_id   TEXT,
        role         TEXT NOT NULL DEFAULT 'member',
        grants_guest INTEGER NOT NULL DEFAULT 0,
        max_uses     INTEGER,
        uses         INTEGER NOT NULL DEFAULT 0,
        expires_at   INTEGER,
        created_by   TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_invites_token ON invites (token);");
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_invites_group_id ON invites (group_id);");
  },
};

export const m0022ChannelPermissions: Migration = {
  // Per-channel permission overrides (§5.2.1). Nullable JSON column holding a
  // `ChannelPermissions` object; null/absent means the channel inherits the
  // group's permissions and tier. ADD COLUMN is safe on a STRICT table because
  // the column is nullable with no default.
  id: "0022_channel_permissions",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(channels)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("permissions")) {
      sqlite.exec("ALTER TABLE channels ADD COLUMN permissions TEXT;");
    }
  },
};

export const m0024GroupRoles: Migration = {
  // Custom role catalogue (§5.2): a per-group `roles` JSON list backing custom
  // roles. ADD COLUMN with a default, then backfill existing groups with the
  // canonical catalogue so their member dropdowns offer roles to assign.
  id: "0024_group_roles",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(groups)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("roles")) {
      sqlite.exec("ALTER TABLE groups ADD COLUMN roles TEXT NOT NULL DEFAULT '[]';");
      sqlite.exec(
        `UPDATE groups SET roles = '[{"name":"admin","color":"#9837be"},{"name":"member","color":"#37a8be"},{"name":"guest","color":"#8a8f98"}]' WHERE roles = '[]';`,
      );
    }
  },
};

export const m0025GroupMembersDisplayNameOverride: Migration = {
  // Per-group display name (Overboard "Per-group display name"): a nullable
  // `display_name_override` on `group_members`. When set it overrides the
  // member's GLOBAL `UserProfile.displayName` within THIS group only
  // (Discord-server-nickname style); NULL/absent → use the global name.
  // ADD COLUMN is safe on a STRICT table because the column is nullable with
  // no default. Guarded so a re-run is a no-op.
  id: "0025_group_members_display_name_override",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(group_members)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("display_name_override")) {
      sqlite.exec("ALTER TABLE group_members ADD COLUMN display_name_override TEXT;");
    }
  },
};

export const m0027GroupsAvatar: Migration = {
  // Group avatars (Overboard "Group avatars"): a nullable `avatar` image URL
  // on `groups`, mirroring the per-user `users.avatar` column. Set via the
  // existing PATCH /api/groups/{id} (no new endpoint); the image is uploaded
  // through POST /api/media and the returned https url stored here.
  // ADD COLUMN is safe on a STRICT table because the column is nullable with
  // no default. Guarded so a re-run is a no-op.
  id: "0027_groups_avatar",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(groups)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("avatar")) {
      sqlite.exec("ALTER TABLE groups ADD COLUMN avatar TEXT;");
    }
  },
};

export const m0043InvitesTokenDigest: Migration = {
  // Invite tokens are bearer secrets (§5.6): store only a SHA-256 digest so a
  // database leak does not reveal them. `token` becomes `token_digest`
  // (lowercase hex SHA-256 of the token's UTF-8 bytes, the encoding of
  // `inviteTokenDigest` in `provider/invites.ts`).
  //
  // Existing invites are CONVERTED, not invalidated: each stored plaintext
  // token is digested, so join links already shared keep working, and the
  // plaintext is gone once the old table is dropped. SQLite cannot drop a
  // UNIQUE column in place, so the table is rebuilt (create new → copy → drop
  // → rename) inside the migration's transaction and the group index
  // re-created; the UNIQUE constraint indexes `token_digest` lookups.
  // Nothing references `invites` through a foreign-key constraint.
  id: "0043_invites_token_digest",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE invites_new (
        id           TEXT PRIMARY KEY,
        group_id     TEXT NOT NULL,
        token_digest TEXT NOT NULL UNIQUE,
        channel_id   TEXT,
        role         TEXT NOT NULL DEFAULT 'member',
        grants_guest INTEGER NOT NULL DEFAULT 0,
        max_uses     INTEGER,
        uses         INTEGER NOT NULL DEFAULT 0,
        expires_at   INTEGER,
        created_by   TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      ) STRICT;
    `);
    const insert = sqlite.prepare(
      `INSERT INTO invites_new (id, group_id, token_digest, channel_id, role, grants_guest,
         max_uses, uses, expires_at, created_by, created_at)
       SELECT id, group_id, ?, channel_id, role, grants_guest,
         max_uses, uses, expires_at, created_by, created_at
       FROM invites WHERE id = ?`,
    );
    const rows = sqlite
      .query<{ id: string; token: string }, []>("SELECT id, token FROM invites")
      .all();
    for (const row of rows) {
      const digest = Buffer.from(sha256(new TextEncoder().encode(row.token))).toString("hex");
      insert.run(digest, row.id);
    }
    sqlite.exec("DROP TABLE invites;");
    sqlite.exec("ALTER TABLE invites_new RENAME TO invites;");
    sqlite.exec("CREATE INDEX idx_invites_group_id ON invites (group_id);");
  },
};

export const m0050GuestRolesReset: Migration = {
  // A guest account's role is always `guest` (§4.8): reset the memberships in
  // which one holds another role, given before role changes were refused (§5.7).
  //  - A guest OWNER is kept: its ownership ends only by a transfer.
  //  - A guest is a LOCAL account with `users.guest = 1`. A claimed or merged one
  //    is a full account (its memberships carry that account's actor) and keeps
  //    its role; so does a remote actor whose handle equals a local guest's.
  // Telling a remote namesake apart needs the authority this provider had when it
  // created the guest ({@link guestHomes}). DOMAIN alone does not do: it may be
  // mistyped, and members under the wrong name (users who joined meanwhile, or
  // remote namesakes) prove nothing. So when there is a row to judge it DEFERS
  //  - if no domain is configured, or any provable home is not that domain;
  //  - if a guest to judge has no provable home and either no other guest proves
  //    the domain or the row is under another authority.
  // Nothing depends on it: role changes already refuse. Idempotent.
  id: "0050_guest_roles_reset",
  independent: true,
  up: (sqlite, { domain, log = console.log }) => {
    const toReset = sqlite
      .query<{ groupId: string; user: string; handle: string }, []>(
        `SELECT m.group_id AS groupId, m.user, u.handle FROM group_members m
           JOIN users u ON u.handle = substr(m.user, 1, instr(m.user, '@') - 1)
          WHERE u.guest = 1 AND m.role NOT IN ('owner', 'guest')`,
      )
      .all();
    if (toReset.length === 0) return;
    if (domain === undefined) {
      throw new MigrationDeferred(
        "DOMAIN is not configured, so guest accounts cannot be told from remote members. Set DOMAIN to this provider's public hostname; guests keep their stored roles meanwhile",
      );
    }
    const homes = guestHomes(sqlite);
    const otherHome = [...homes.values()].find((home) => home !== domain);
    if (otherHome !== undefined) {
      throw new MigrationDeferred(
        `a guest account was created under "${otherHome}", not "${domain}"; guests keep their stored roles until DOMAIN is corrected`,
      );
    }
    const isLocal = ({ user }: { user: string }) => authorityOf(user) === domain;
    const unproven = toReset.find((m) => !homes.has(m.handle) && (homes.size === 0 || !isLocal(m)));
    if (unproven !== undefined) {
      throw new MigrationDeferred(
        `the data does not show whether ${unproven.user} is this provider's guest or a remote member; guests keep their stored roles meanwhile`,
      );
    }
    const reset = sqlite.prepare(
      "UPDATE group_members SET role = 'guest' WHERE group_id = ? AND user = ?",
    );
    const local = toReset.filter(isLocal);
    for (const m of local) reset.run(m.groupId, m.user);
    if (local.length > 0) log(`[migrate] reset the role of ${local.length} guest membership(s)`);
  },
};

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

export const m0051GroupsOwnerSync: Migration = {
  // `groups.owner` (the served `Group.owner`, and who may delete the group) was
  // not updated by an ownership transfer, so a former owner could still delete
  // the group. Point it at the new owner, but only where one member alone can be
  // that. Several members can hold role `owner`: before invites were validated
  // one could grant it. So a group keeps its value when
  //  - the stored owner holds role `owner`, whoever else does;
  //  - no member, or more than one, holds role `owner`;
  //  - an invite of the group that grants `owner` was redeemed: the one member
  //    may have the role from it, not from the stored owner;
  //  - the stored owner is a member, but joined after the group was created. It
  //    may be an account a guest owner was merged into: it kept its own
  //    membership, and its claim, but did not get the role (§4.8.1).
  // Extra `owner` memberships are left alone. Idempotent.
  id: "0051_groups_owner_sync",
  up: (sqlite, { log = console.log }) => {
    const stale = sqlite
      .query<{ id: string; owners: number; heir: string; disputed: number }, []>(
        `SELECT g.id, COUNT(*) AS owners, MIN(m.user) AS heir,
                EXISTS (SELECT 1 FROM invites i
                         WHERE i.group_id = g.id AND i.role = 'owner' AND i.uses > 0)
                OR EXISTS (SELECT 1 FROM group_members s
                            WHERE s.group_id = g.id AND s.user = g.owner
                              AND s.joined_at <> g.created_at) AS disputed
           FROM groups g JOIN group_members m ON m.group_id = g.id AND m.role = 'owner'
          WHERE NOT EXISTS (SELECT 1 FROM group_members o
                             WHERE o.group_id = g.id AND o.user = g.owner AND o.role = 'owner')
          GROUP BY g.id ORDER BY g.id`,
      )
      .all();
    const update = sqlite.prepare("UPDATE groups SET owner = ? WHERE id = ?");
    const kept: string[] = [];
    for (const g of stale) {
      if (g.owners === 1 && !g.disputed) update.run(g.heir, g.id);
      else kept.push(g.id);
    }
    if (kept.length > 0) {
      log(`[migrate] left the owner of ${kept.length} group(s) unsettled: ${kept.join(", ")}`);
    }
  },
};
