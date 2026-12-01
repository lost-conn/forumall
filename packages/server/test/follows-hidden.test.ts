/**
 * A follow never tells its owner whether a channel hidden from them still exists
 * (§11.3, §7.6): for every spelling a follow can be stored under, and every
 * spelling a request can name it by, a channel the owner has lost access to and
 * one since deleted give the same status, body and follow list. Also once
 * migration 0047 has run AFTER the loss of access, and after a DOMAIN change. The
 * clock stands still, so every byte is compared: a new follow's `createdAt` too.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FollowsResponseSchema } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import { migrate } from "../src/db/migrate.ts";
import { follows, groupMembers } from "../src/db/schema.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  addMember,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const M0047 = "0047_follows_canonical_channel_refs";
const OLD_DOMAIN = "old.test";

interface Place {
  groupId: string;
  channelId: string;
}
type Spell = (p: Place) => string;

const path = (p: Place) => `/api/groups/${p.groupId}/channels/${p.channelId}`;
/** The channel id with its first character percent-escaped. */
const escaped = (id: string) => `%${id.charCodeAt(0).toString(16).toUpperCase()}${id.slice(1)}`;
const bareId: Spell = (p) => p.channelId;

/** Channel URI spellings under `domain` that name the channel, by name. */
const naming = (domain: string): Record<string, Spell> => ({
  https: (p) => `https://${domain}${path(p)}`,
  http: (p) => `http://${domain}${path(p)}`,
  query: (p) => `https://${domain}${path(p)}?x=1`,
  fragment: (p) => `https://${domain}${path(p)}#f`,
  "http, query and fragment": (p) => `http://${domain}${path(p)}?x=1#f`,
  "host case and port": (p) => `https://${domain.toUpperCase()}:443${path(p)}`,
  "port with zeros": (p) => `https://${domain}:0443${path(p)}`,
  "dot segment": (p) => `https://${domain}/x/..${path(p)}`,
  "wrong group": (p) => `https://${domain}${path({ ...p, groupId: "grp_wrong" })}`,
  "wrong group, http": (p) => `http://${domain}${path({ ...p, groupId: "grp_wrong" })}?x=1`,
});

/** URIs under `domain` the old code could store that name no channel. */
const namingNothing = (domain: string): Record<string, Spell> => ({
  "trailing slash": (p) => `https://${domain}${path(p)}/`,
  "old path": (p) => `https://${domain}/channels/${p.channelId}`,
  userinfo: (p) => `https://x@${domain}${path(p)}`,
  "percent escape": (p) =>
    `https://${domain}/api/groups/${p.groupId}/channels/${escaped(p.channelId)}`,
  "bad port": (p) => `https://${domain}:99999${path(p)}`,
});

let tmp: string;
let b: Booted;
let bob: Signer;
/** Two channels bob can no longer read: one exists, one is deleted. */
let hidden: Place;
let deleted: Place;

beforeAll(async () => {
  setSystemTime(new Date());
  tmp = mkdtempSync(join(tmpdir(), "forumall-follows-hidden-"));
  b = boot(tmp, "hidden");
  const alice = await registerUserWithKey(b, "alice");
  bob = await registerUserWithKey(b, "bob");
  const lost = async (): Promise<Place> => {
    const p = await makeGroupChannel(b, alice, "group");
    addMember(b, p.groupId, bob, "member");
    b.db.drizzle
      .delete(groupMembers)
      .where(and(eq(groupMembers.groupId, p.groupId), eq(groupMembers.user, bob.actor)))
      .run();
    return p;
  };
  hidden = await lost();
  deleted = await lost();
  expect((await signedReq(b, alice, "DELETE", path(deleted))).status).toBe(204);
});
afterAll(() => {
  setSystemTime();
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** Run 0047 over the rows stored now, as an upgrade under `domain` would. */
function run0047(domain: string): void {
  b.db.sqlite.query("DELETE FROM _migrations WHERE id = ?").run(M0047);
  expect(migrate(b.db, { domain, log: () => {} })).toEqual([M0047]);
}

/** `text` with the ids of `p` replaced by placeholders. */
const anonymous = (text: string, p: Place) =>
  text
    .replaceAll(p.groupId, "GROUP")
    .replaceAll(p.channelId, "CHANNEL")
    .replaceAll(escaped(p.channelId), "ESCAPED");

interface Answer {
  status: number;
  body: string;
}

async function request(p: Place, method: string, ref?: string): Promise<Answer> {
  const res =
    method === "POST"
      ? await signedReq(b, bob, method, "/api/me/follows", { channel: ref })
      : await signedReq(
          b,
          bob,
          method,
          ref === undefined ? "/api/me/follows" : `/api/me/follows/${encodeURIComponent(ref)}`,
        );
  return { status: res.status, body: anonymous(await res.text(), p) };
}

/** Everything bob sees of a follow stored as `stored`, then named as `named`. */
async function observe(p: Place, stored: Spell, named: Spell, migrateUnder?: string) {
  b.db.drizzle.delete(follows).run();
  b.db.drizzle
    .insert(follows)
    .values({ owner: "bob", channel: stored(p), createdAt: 1000, metadata: "[]" })
    .run();
  if (migrateUnder !== undefined) run0047(migrateUnder);
  const list = () => request(p, "GET");
  return {
    listed: await list(),
    unfollow: await request(p, "DELETE", named(p)),
    listedAfter: await list(),
    repeat: await request(p, "DELETE", named(p)), // a retry after a lost answer
    follow: await request(p, "POST", named(p)),
    listedLast: await list(),
  };
}

const isEmpty = (list: Answer) =>
  FollowsResponseSchema.parse(JSON.parse(list.body)).follows.length === 0;

/** Compare the two channels for one stored spelling against every named one. */
async function compare(
  stored: Spell,
  names: Record<string, Spell>,
  removes: (named: Spell) => boolean,
  migrateUnder?: string,
): Promise<void> {
  for (const [by, named] of Object.entries(names)) {
    const seen = await observe(hidden, stored, named, migrateUnder);
    expect({ by, ...seen }).toEqual({
      by,
      ...(await observe(deleted, stored, named, migrateUnder)),
    });
    expect({ by, statuses: [seen.unfollow.status, seen.repeat.status] }).toEqual({
      by,
      statuses: [204, 204],
    });
    expect({ by, listed: !isEmpty(seen.listed) }).toEqual({ by, listed: true });
    expect({ by, removed: isEmpty(seen.listedAfter) }).toEqual({ by, removed: removes(named) });
  }
}

describe("a hidden channel answers exactly as a deleted one, named by every spelling", () => {
  const namingOwn: Record<string, Spell> = { "bare id": bareId, ...naming(DOMAIN) };
  const own: Record<string, Spell> = { ...namingOwn, ...namingNothing(DOMAIN) };
  const namesChannel = new Set(Object.values(namingOwn));

  for (const [when, domain] of [
    ["not migrated", undefined],
    ["0047 run after the loss of access", DOMAIN],
    ["0047 run after it under another DOMAIN", OLD_DOMAIN],
  ] as const) {
    for (const [name, stored] of Object.entries(own)) {
      test(`stored as ${name}, ${when}`, async () => {
        // Its own spelling removes it, and so does any that names its channel.
        const removes = (named: Spell) =>
          named === stored || (namesChannel.has(stored) && namesChannel.has(named));
        await compare(stored, own, removes, domain);
      }, 60_000);
    }
  }

  // Stored and migrated while DOMAIN was another: whether or not their channel
  // is here, these are remote URIs under the present DOMAIN.
  const old: Record<string, Spell> = { ...naming(OLD_DOMAIN), ...namingNothing(OLD_DOMAIN) };
  for (const [name, stored] of Object.entries(old)) {
    test(`stored as ${name} under an old DOMAIN, migrated there`, async () => {
      for (const named of [stored, bareId, own.https ?? bareId]) {
        await compare(stored, { [name]: named }, (n) => n === stored, OLD_DOMAIN);
      }
    }, 60_000);
  }
});
