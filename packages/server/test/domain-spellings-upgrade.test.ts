/**
 * Upgrades from real servers of earlier versions. Each fixture is a database that
 * the `index.ts` of 4ed2123^ (`old`: before signers had to be spelled canonically)
 * or of 327cb8c (`main`: the last version before the step) stored through its own
 * API, under a DOMAIN written with upper case, `:443`, a trailing dot or as an
 * international name (`fixtures/domain-spellings/generate.ts`). A `rollback`
 * fixture is one that this tree's server upgraded, after which `main` ran on it
 * again and stored more. This tree's server boots on each, as a process; then every
 * user, signing in the canonical spelling with the key it was given, sees its
 * conversations, their history, its groups and roles, contacts, privacy lists and
 * read markers, and the counts prove that no row was lost or given to another actor
 * (`helpers/domain-upgrade-checks.ts`). A boot killed during the step is
 * `domain-spellings-kill.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { bootOnce, fixtures, writeFixture } from "./helpers/domain-fixtures.ts";
import { expectUpgraded, stored, tallyOf } from "./helpers/domain-upgrade-checks.ts";
import { bootTestTimeout } from "./helpers/server-process.ts";
import { useTmpDir } from "./helpers/signed-routes.ts";

const tmp = useTmpDir("forumall-domain-upgrade-");

describe.each(fixtures().map((f) => [f.label, f] as const))("%s", (label, info) => {
  test(
    "boots, rewrites every spelling of DOMAIN, and every user finds all it had",
    async () => {
      const dbPath = join(tmp(), `${label}.sqlite`);
      writeFixture(label, dbPath);
      const before = stored(dbPath);
      const out = await bootOnce(dbPath, info.domain, join(tmp(), `${label}.d`));
      expect(out).not.toContain("⚠");
      await expectUpgraded(dbPath, info, before, tmp());

      // A second boot finds nothing to do and changes nothing.
      const settled = tallyOf(dbPath);
      expect(await bootOnce(dbPath, info.domain, join(tmp(), `${label}.d`))).not.toContain(
        "were stored under another spelling",
      );
      expect(tallyOf(dbPath)).toEqual(settled);
    },
    bootTestTimeout(2, 30_000),
  );
});
