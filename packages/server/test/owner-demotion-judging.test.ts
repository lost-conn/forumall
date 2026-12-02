/**
 * The demotion of further owners (spec §5.7 "The group's owner") judges each member
 * alone: one with a guest's handle becomes `guest` only when this provider's own
 * records show it to be that guest, under the DOMAIN of now or under the one the
 * guest was created under, and `admin` otherwise, including when the records do not
 * classify it. Nobody keeps role `owner` for that, whatever the DOMAIN was and
 * whoever joined.
 */
import { describe, expect, test } from "bun:test";

import type { Db } from "../src/db/index.ts";
import {
  ALICE,
  CREATED,
  DOMAIN,
  type Row,
  addGroup,
  addGuest,
  boot,
  marks,
  recordAuthorities,
  roles,
  useOldDbs,
} from "./helpers/old-group-owners.ts";

const oldDb = useOldDbs("owner-demotion-judging");

const BOB = "g bob@p.test";
/** The group of the further owners: bob, who has no guest's handle, too. */
function furtherOwners(db: Db, ...members: Row[]): void {
  addGroup(db, "g", ALICE, [ALICE, "owner"], ["bob@p.test", "owner"], ...members);
}

/** A group with the guest `handle`, whose membership shows it was created under `domain`. */
function provenGuest(db: Db, handle: string, domain: string): void {
  addGuest(db, handle, `home-${handle}`);
  addGroup(
    db,
    `home-${handle}`,
    ALICE,
    [ALICE, "owner"],
    [`${handle}@${domain}`, "guest", CREATED],
  );
}

interface Case {
  what: string;
  setup: (db: Db) => void;
  domain?: string | null;
  /** The role each further owner with a guest's handle is demoted to. */
  roles: Record<string, "admin" | "guest">;
}

const CASES: Case[] = [
  {
    what: "DOMAIN is not configured, and nothing records the address of the guests",
    domain: null,
    setup: (db) => {
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@p.test", "owner"], ["gina@far.test", "owner"]);
    },
    roles: { "gina@p.test": "admin", "gina@far.test": "admin" },
  },
  {
    what: "DOMAIN is not configured, but the provider is recorded to have had the guest's address",
    domain: null,
    setup: (db) => {
      recordAuthorities(db, DOMAIN);
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@p.test", "owner"], ["gina@far.test", "owner"]);
    },
    roles: { "gina@p.test": "guest", "gina@far.test": "admin" },
  },
  {
    what: "DOMAIN is mistyped: a member under it is the guest account, which signs as it now",
    domain: "typo.test",
    setup: (db) => {
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@p.test", "owner"], ["gina@typo.test", "owner"]);
    },
    roles: { "gina@p.test": "admin", "gina@typo.test": "guest" },
  },
  {
    what: "DOMAIN is mistyped, and the address the guest was created under is recorded",
    domain: "typo.test",
    setup: (db) => {
      recordAuthorities(db, DOMAIN);
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@p.test", "owner"], ["gina@typo.test", "owner"]);
    },
    roles: { "gina@p.test": "guest", "gina@typo.test": "guest" },
  },
  {
    what: "the guest's founding membership is gone, and no guest shows the domain: a member under it is still the guest",
    setup: (db) => {
      addGuest(db, "mal", null);
      furtherOwners(db, ["mal@evil.test", "owner"], ["mal@p.test", "owner"]);
    },
    roles: { "mal@evil.test": "admin", "mal@p.test": "guest" },
  },
  {
    what: "the same under a recorded former DOMAIN: nothing shows the guest was created there",
    setup: (db) => {
      recordAuthorities(db, "old.test");
      addGuest(db, "mal", null);
      provenGuest(db, "gina", "old.test");
      furtherOwners(db, ["mal@old.test", "owner"], ["mal@p.test", "owner"]);
    },
    roles: { "mal@old.test": "admin", "mal@p.test": "guest" },
  },
  {
    what: "the provider was renamed, has guests from before and after, and recorded the former DOMAIN",
    setup: (db) => {
      recordAuthorities(db, "old.test");
      provenGuest(db, "olga", "old.test");
      provenGuest(db, "gina", DOMAIN);
      addGuest(db, "lost", null);
      furtherOwners(
        db,
        ["olga@old.test", "owner"],
        ["gina@p.test", "owner"],
        ["gina@old.test", "owner"], // a user, now remote, of the guest's handle
        ["gina@far.test", "owner"],
        ["lost@p.test", "owner"],
        ["lost@old.test", "owner"], // may be the guest, from before the rename
      );
    },
    roles: {
      "olga@old.test": "guest",
      "gina@p.test": "guest",
      "gina@old.test": "admin",
      "gina@far.test": "admin",
      "lost@p.test": "guest",
      "lost@old.test": "admin",
    },
  },
  {
    what: "the same, but the former DOMAIN is from before it was recorded",
    setup: (db) => {
      provenGuest(db, "olga", "old.test");
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["olga@old.test", "owner"], ["gina@p.test", "owner"]);
    },
    roles: { "olga@old.test": "admin", "gina@p.test": "guest" },
  },
  {
    what: "the provider was renamed, recorded the former DOMAIN, and has no guest from after",
    setup: (db) => {
      recordAuthorities(db, "old.test");
      provenGuest(db, "olga", "old.test");
      furtherOwners(db, ["olga@old.test", "owner"], ["olga@far.test", "owner"]);
    },
    roles: { "olga@old.test": "guest", "olga@far.test": "admin" },
  },
  {
    what: "a former DOMAIN recorded in another spelling, the membership in a third",
    setup: (db) => {
      recordAuthorities(db, "OLD.test:443");
      provenGuest(db, "olga", "Old.Test");
      furtherOwners(db, ["olga@old.TEST", "owner"], ["olga@old.test:8443", "owner"]);
    },
    roles: { "olga@old.TEST": "guest", "olga@old.test:8443": "admin" },
  },
  {
    what: "a user of a former DOMAIN, another provider's by now, joined right after a guest",
    setup: (db) => {
      recordAuthorities(db, "old.test");
      provenGuest(db, "gina", DOMAIN);
      db.sqlite.exec(
        `INSERT INTO group_members (group_id, user, role, joined_at) VALUES ('home-gina', 'gina@old.test', 'guest', ${CREATED})`,
      );
      furtherOwners(db, ["gina@old.test", "owner"], ["gina@p.test", "owner"]);
    },
    roles: { "gina@old.test": "admin", "gina@p.test": "guest" },
  },
  // Two possible former homes are no home, whichever was stored first.
  ...(
    [
      ["old.test", "older.test"],
      ["older.test", "old.test"],
    ] as const
  ).map(([first, second]) => ({
    what: `founding memberships under two former DOMAINs, ${first} stored first, none under the current one`,
    setup: (db: Db) => {
      recordAuthorities(db, "old.test", "older.test");
      provenGuest(db, "gina", first);
      db.sqlite.exec(
        `INSERT INTO group_members (group_id, user, role, joined_at) VALUES ('home-gina', 'gina@${second}', 'guest', ${CREATED})`,
      );
      furtherOwners(db, ["gina@old.test", "owner"], ["gina@older.test", "owner"]);
    },
    roles: { "gina@old.test": "admin", "gina@older.test": "admin" } as Case["roles"],
  })),
  {
    what: "an attacker joined right after a guest, who then left",
    setup: (db) => {
      provenGuest(db, "mal", "evil.test"); // only the attacker's membership is left
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(
        db,
        ["mal@evil.test", "owner"],
        ["mal@far.test", "owner"],
        ["mal@p.test", "owner"],
        ["gina@p.test", "owner"],
        ["gina@evil.test", "owner"],
      );
    },
    roles: {
      "mal@evil.test": "admin",
      "mal@far.test": "admin",
      "mal@p.test": "guest",
      "gina@p.test": "guest",
      "gina@evil.test": "admin",
    },
  },
  {
    what: "an attacker joined right after the only guest, who is still there",
    setup: (db) => {
      provenGuest(db, "mal", "evil.test");
      db.sqlite.exec(
        `INSERT INTO group_members (group_id, user, role, joined_at) VALUES ('home-mal', 'mal@p.test', 'guest', ${CREATED})`,
      );
      furtherOwners(
        db,
        ["mal@evil.test", "owner"],
        ["mal@far.test", "owner"],
        ["mal@p.test", "owner"],
      );
    },
    roles: { "mal@evil.test": "admin", "mal@far.test": "admin", "mal@p.test": "guest" },
  },
  {
    what: "an authority that is none is nobody's",
    setup: (db) => {
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@", "owner"], ["@p.test", "owner"]);
    },
    roles: { "gina@": "admin", "@p.test": "admin" },
  },
];

describe("a further owner with a guest's handle", () => {
  for (const [i, { what, setup, domain = DOMAIN, roles: expected }] of CASES.entries()) {
    test(what, () => {
      const db = oldDb(`case-${i}`);
      setup(db);
      const before = roles(db);
      const want: Record<string, string> = { ...before, [BOB]: "admin" };
      for (const [user, role] of Object.entries(expected)) want[`g ${user}`] = role;

      const { log, warnings } = boot(db, domain ?? undefined);
      expect(roles(db)).toEqual(want);
      expect(marks(db)).toEqual(
        Object.fromEntries(
          [BOB, ...Object.keys(expected).map((u) => `g ${u}`)].map((m) => [m, "done"]),
        ),
      );
      // Everyone is demoted on this boot and named, nobody is left waiting.
      const demoted = log.filter((line) => line.startsWith("[server]   g: "));
      expect(demoted.sort()).toEqual(
        Object.entries({ "bob@p.test": "admin", ...expected })
          .map(([user, role]) => `[server]   g: ${user} is now ${role}`)
          .sort(),
      );
      expect(warnings).toEqual([]);

      // Nothing more on the next boot.
      expect(boot(db, domain ?? undefined)).toEqual({ applied: false, log: [], warnings: [] });
      expect(roles(db)).toEqual(want);
    });
  }

  test("one the records do not classify is demoted to `admin` at once, and only once", () => {
    const db = oldDb("once");
    addGuest(db, "gina", "home-gina");
    furtherOwners(db, ["gina@old.test", "owner"]);
    boot(db, DOMAIN);
    expect(roles(db)).toMatchObject({ "g gina@old.test": "admin" });
    // The records later show the guest was created there: what was done stays done.
    recordAuthorities(db, "old.test");
    addGroup(db, "home-gina", ALICE, [ALICE, "owner"], ["gina@old.test", "guest", CREATED]);
    expect(boot(db, DOMAIN)).toEqual({ applied: false, log: [], warnings: [] });
    expect(roles(db)).toMatchObject({ "g gina@old.test": "admin" });
  });

  test("the log names each, escaped", () => {
    const db = oldDb("escaped");
    addGuest(db, "gina", null);
    furtherOwners(db, ["gina@\x1b[31m", "owner"]);
    const { log } = boot(db, DOMAIN);
    expect(log).toContain("[server]   g: gina@\\u{1b}[31m is now admin");
  });
});
