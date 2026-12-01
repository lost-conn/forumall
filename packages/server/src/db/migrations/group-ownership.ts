/** Migrations of a group's ownership (§5.7 "The group's owner"). */
import type { Migration } from "../migration-types.ts";

/**
 * The id of an unreleased version of 0055, which demoted the members itself. It is
 * never to be used again.
 */
const UNRELEASED_0055 = "0055_group_owners_demoted";

export const m0055FurtherGroupOwners: Migration = {
  // The user in a group's `owner` field is its only owner. When that member holds
  // role `owner`, every other member with it (from an `owner` invite, before those
  // were refused) is due to be demoted: `provider/owner-demotions.ts` does that,
  // on this boot or, for a member who cannot be judged yet, on a later one. Only
  // the members due here ever are, each once. When the field's user does not hold
  // the role the ownership is disputed and nobody is due.
  //
  // A database on which the unreleased version ran has had its demotions: nobody
  // is due there, so that nobody is demoted twice. Where that version deferred it
  // changed nothing and left no trace, so this runs as on any other.
  id: "0055_further_group_owners",
  up: (sqlite, { log = console.log }) => {
    sqlite.exec("ALTER TABLE group_members ADD COLUMN owner_demotion TEXT;");
    if (sqlite.query("SELECT 1 FROM _migrations WHERE id = ?").get(UNRELEASED_0055) !== null) {
      log(
        `[migrate] an unreleased version of this software (${UNRELEASED_0055}) has demoted the further owners of groups here: what it did is kept, and nobody is demoted again`,
      );
      return;
    }
    sqlite.exec(`
      UPDATE group_members SET owner_demotion = 'due'
       WHERE role = 'owner' AND EXISTS (
         SELECT 1 FROM groups g
           JOIN group_members s ON s.group_id = g.id AND s.user = g.owner AND s.role = 'owner'
          WHERE g.id = group_members.group_id AND g.owner <> group_members.user);
    `);
  },
};
