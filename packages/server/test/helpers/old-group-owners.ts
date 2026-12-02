/**
 * Databases from before migration 0055 with further owners of groups, for the
 * tests of their demotion (spec §5.7 "The group's owner").
 */
import { afterAll, beforeAll, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../../src/db/migrate.ts";
import { settleFurtherOwners } from "../../src/provider/owner-demotions.ts";

export const MARKING = "0055_further_group_owners";
export const DOMAIN = "p.test";
export const ALICE = "alice@p.test";
export const CREATED = 1_000;
/** Too late for the membership to be the one a guest was created with. */
export const LATER = 9_000;

/** Registers the cleanup; call once per test file. */
export function useOldDbs(label: string) {
  let tmp = "";
  const open: Db[] = [];
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), `forumall-${label}-`));
  });
  afterAll(() => {
    for (const db of open) db.sqlite.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A database from before 0055: every earlier migration applied, not this one. */
  return function oldDb(name: string): Db {
    const db = openDb(join(tmp, `${name}.sqlite`));
    open.push(db);
    const index = migrations.findIndex((m) => m.id === MARKING);
    expect(index).toBeGreaterThan(0);
    runMigrations(db, migrations.slice(0, index), { domain: DOMAIN });
    return db;
  };
}

// Plain SQL: the tables have the columns of their time, not of today's schema.
export type Row = [user: string, role: string, joinedAt?: number];

export function addGroup(db: Db, id: string, owner: string, ...members: Row[]): void {
  db.sqlite
    .prepare(
      `INSERT INTO groups (id, name, owner, join_policy, tier, permissions, roles, metadata, created_at, updated_at)
       VALUES (?, 'G', ?, 'open', 'public', '{}', '[]', '[]', ?, ?)`,
    )
    .run(id, owner, CREATED, CREATED);
  const insert = db.sqlite.prepare(
    `INSERT INTO group_members (group_id, user, role, display_name_override, joined_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const [user, role, joinedAt = LATER] of members) {
    insert.run(id, user, role, `nick ${user}`, joinedAt);
  }
}

/** A guest created in `group`; a membership joined at CREATED proves its home. */
export function addGuest(db: Db, handle: string, group: string | null): void {
  db.sqlite
    .prepare("INSERT INTO users (handle, guest, guest_group_id, created_at) VALUES (?, 1, ?, ?)")
    .run(handle, group, CREATED);
}

export function rows(db: Db, sql: string): Record<string, unknown>[] {
  return db.sqlite.query<Record<string, unknown>, []>(sql).all();
}

/** `{ "group user": role }` of every membership. */
export function roles(db: Db): Record<string, string> {
  const members = rows(db, "SELECT group_id, user, role FROM group_members");
  return Object.fromEntries(members.map((m) => [`${m.group_id} ${m.user}`, String(m.role)]));
}

/** `{ "group user": mark }` of every membership that has a mark (`due` or `done`). */
export function marks(db: Db): Record<string, string> {
  const marked = rows(db, "SELECT * FROM group_members WHERE owner_demotion IS NOT NULL");
  return Object.fromEntries(
    marked.map((m) => [`${m.group_id} ${m.user}`, String(m.owner_demotion)]),
  );
}

/**
 * Records that this provider has had `authorities` (as DOMAIN or MEDIA_ORIGIN), as
 * the `migrate` of a boot under each of them did.
 */
export function recordAuthorities(db: Db, ...authorities: string[]): void {
  const record = db.sqlite.prepare(
    "INSERT OR IGNORE INTO media_authorities (authority) VALUES (?)",
  );
  for (const authority of authorities) record.run(authority);
}

/** The authority a boot without DOMAIN runs under (`config.ts`, PORT unset). */
export const FALLBACK = "localhost:3000";

/**
 * What `src/index.ts` does on a boot: the migrations, then the demotions. `domain`
 * is the configured DOMAIN; without it the provider runs under {@link FALLBACK}.
 */
export function boot(db: Db, domain?: string) {
  const log: string[] = [];
  const applied = migrate(db, {
    ...(domain !== undefined ? { domain } : {}),
    authority: domain ?? FALLBACK,
    onDeferred: () => {},
    log: (line) => log.push(line),
  });
  const warnings: string[] = [];
  const logged = spyOn(console, "log").mockImplementation((text) => {
    log.push(...String(text).split("\n"));
  });
  const warned = spyOn(console, "warn").mockImplementation((text) => {
    warnings.push(...String(text).split("\n"));
  });
  try {
    settleFurtherOwners(db, domain ?? FALLBACK);
  } finally {
    logged.mockRestore();
    warned.mockRestore();
  }
  return { applied: applied.includes(MARKING), log, warnings };
}
