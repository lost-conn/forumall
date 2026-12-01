/**
 * The demotion of further owners (spec §5.7 "The group's owner") judges each member
 * alone: one with a guest's handle who cannot be told from that guest waits, and
 * keeps nobody else from being demoted, whatever the DOMAIN was and whoever joined.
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
  roles,
  useOldDbs,
} from "./helpers/old-group-owners.ts";

const oldDb = useOldDbs("owner-demotion-judging");

const BOB = "g bob@p.test";
/** The group of the further owners: bob, whom nothing keeps from being judged, too. */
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
  /** The role of each further owner with a guest's handle; `owner`: waits. */
  roles: Record<string, "admin" | "guest" | "owner">;
  why?: string;
}

const UNPROVEN = `no stored guest is shown to have been created under ${DOMAIN}`;
const CLAIMED = "a member under its authority joined when a guest was created";

const CASES: Case[] = [
  {
    what: "DOMAIN is not configured",
    domain: null,
    setup: (db) => {
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@p.test", "owner"], ["gina@far.test", "owner"]);
    },
    roles: { "gina@p.test": "owner", "gina@far.test": "owner" },
    why: "DOMAIN is not configured",
  },
  {
    what: "DOMAIN is mistyped",
    domain: "typo.test",
    setup: (db) => {
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["gina@p.test", "owner"], ["gina@typo.test", "owner"]);
    },
    roles: { "gina@p.test": "owner", "gina@typo.test": "owner" },
    why: "no stored guest is shown to have been created under typo.test",
  },
  {
    what: "the guest's founding membership is gone, and no other guest shows the domain",
    setup: (db) => {
      addGuest(db, "mal", null);
      furtherOwners(db, ["mal@evil.test", "owner"], ["mal@p.test", "owner"]);
    },
    roles: { "mal@evil.test": "owner", "mal@p.test": "owner" },
    why: UNPROVEN,
  },
  {
    what: "the same, but another guest shows the domain",
    setup: (db) => {
      addGuest(db, "mal", null);
      provenGuest(db, "gina", DOMAIN);
      furtherOwners(db, ["mal@evil.test", "owner"], ["mal@p.test", "owner"]);
    },
    roles: { "mal@evil.test": "admin", "mal@p.test": "guest" },
  },
  {
    what: "the provider was renamed, and has guests from before and after",
    setup: (db) => {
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
      "olga@old.test": "owner",
      "gina@p.test": "guest",
      "gina@old.test": "admin",
      "gina@far.test": "admin",
      "lost@p.test": "guest",
      "lost@old.test": "owner",
    },
    why: CLAIMED,
  },
  {
    what: "the provider was renamed, and has no guest from after",
    setup: (db) => {
      provenGuest(db, "olga", "old.test");
      furtherOwners(db, ["olga@old.test", "owner"], ["olga@far.test", "owner"]);
    },
    roles: { "olga@old.test": "owner", "olga@far.test": "owner" },
    why: UNPROVEN,
  },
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
      "mal@evil.test": "owner",
      "mal@far.test": "admin",
      "mal@p.test": "guest",
      "gina@p.test": "guest",
      "gina@evil.test": "admin",
    },
    why: CLAIMED,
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
    roles: { "mal@evil.test": "owner", "mal@far.test": "admin", "mal@p.test": "guest" },
    why: CLAIMED,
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
  for (const [i, { what, setup, domain = DOMAIN, roles: expected, why }] of CASES.entries()) {
    test(what, () => {
      const db = oldDb(`case-${i}`);
      setup(db);
      const before = roles(db);
      const want: Record<string, string> = { ...before, [BOB]: "admin" };
      for (const [user, role] of Object.entries(expected)) want[`g ${user}`] = role;
      const waiting = Object.entries(expected).flatMap(([user, r]) =>
        r === "owner" ? [user] : [],
      );
      waiting.sort();

      const { warnings } = boot(db, domain ?? undefined);
      expect(roles(db)).toEqual(want);
      const { [BOB]: bob, ...marked } = marks(db);
      expect(bob).toBe("done");
      expect(marked).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([user, r]) => [
            `g ${user}`,
            r === "owner" ? "due" : "done",
          ]),
        ),
      );
      // The log names those who wait, and why, and no other name for DOMAIN.
      expect(warnings).toEqual(
        waiting.length === 0
          ? []
          : [
              `[server]   ⚠ ${waiting.length} further owner(s) of groups are not demoted yet: they have the handle of a`,
              "[server]     guest account, and it cannot be told whether they are that guest. Each boot tries",
              "[server]     again. The group's owner can remove them or change their role at any time.",
              ...waiting.map((user) => `[server]     g: ${user} (${why})`),
            ],
      );

      // Told again on the next boot; nobody else is touched.
      const again = boot(db, domain ?? undefined);
      expect(again).toEqual({ applied: false, log: [], warnings });
      expect(roles(db)).toEqual(want);
    });
  }

  test("one who waits is demoted on the boot that can judge it, and only then", () => {
    const db = oldDb("later");
    addGuest(db, "gina", null);
    furtherOwners(db, ["gina@p.test", "owner"], ["gina@far.test", "owner"]);
    boot(db, DOMAIN);
    expect(roles(db)).toMatchObject({ "g gina@p.test": "owner", "g gina@far.test": "owner" });
    // A guest is created under the domain.
    provenGuest(db, "hugo", DOMAIN);
    expect(boot(db, DOMAIN)).toEqual({
      applied: false,
      log: [
        "[server] demoted 2 further owner(s) of groups, which have one owner:",
        "[server]   g: gina@far.test is now admin",
        "[server]   g: gina@p.test is now guest",
      ],
      warnings: [],
    });
    expect(boot(db, DOMAIN)).toEqual({ applied: false, log: [], warnings: [] });
  });

  for (const [rest, counted] of [
    [0, []],
    [1, ["[server]     and 1 more"]],
    [2, ["[server]     and 2 more"]],
  ] as const) {
    test(`the warning names 20 of those who wait, escaped, and counts ${rest} more`, () => {
      const db = oldDb(`many-${rest}`);
      addGuest(db, "gina", null);
      const many = Array.from(
        { length: 19 + rest },
        (_, i): Row => [`gina@h${10 + i}.test`, "owner"],
      );
      furtherOwners(db, ["gina@\x1b[31m", "owner"], ...many);
      const { warnings } = boot(db, DOMAIN);
      expect(warnings[3]).toBe(`[server]     g: gina@\\u{1b}[31m (${UNPROVEN})`);
      expect(warnings[22]).toBe(`[server]     g: gina@h28.test (${UNPROVEN})`);
      expect(warnings.slice(23)).toEqual([...counted]);
    });
  }
});
