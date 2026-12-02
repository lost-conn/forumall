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
 * read markers, and the counts prove that no row was lost or given to another actor.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { canonicalActor, deriveDmId, sign } from "@forumall/shared";

import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { InMemoryNonceStore } from "../src/provider/nonce-store.ts";
import type { FixtureInfo } from "./fixtures/domain-spellings/generate.ts";
import {
  bootOnce,
  fixtures,
  otherSpellings,
  tally,
  writeFixture,
} from "./helpers/domain-fixtures.ts";
import { bootTestTimeout } from "./helpers/server-process.ts";
import { useTmpDir } from "./helpers/signed-routes.ts";

const tmp = useTmpDir("forumall-domain-upgrade-");

const canonical = (actor: string) => {
  const c = canonicalActor(actor);
  if (c === null) throw new Error(`not an actor: ${actor}`);
  return c;
};

type Json = Record<string, unknown>;
const items = (body: Json, key = "items") => body[key] as Json[];

/** A client of the upgraded database, in this process. */
function clientOf(dbPath: string, info: FixtureInfo) {
  const config = loadConfig({ DOMAIN: info.domain, DB_PATH: dbPath, DATA_DIR: tmp() });
  const db = openDb(dbPath);
  const app = createApp(config, { db, nonceStore: new InMemoryNonceStore({ startedAt: 0 }) });
  const get = async (user: FixtureInfo["users"][number], path: string) => {
    const [p, query] = path.split("?");
    const signer = { actor: canonical(user.actor), keyId: user.keyId, privateKey: user.privateKey };
    const headers = sign({
      ...{ ...signer, authority: config.domain, method: "GET", path: p ?? path },
      ...(query ? { query } : {}),
    }).headers;
    const res = await app.request(path, { headers });
    expect({ path, as: signer.actor, status: res.status }).toEqual({
      path,
      as: signer.actor,
      status: 200,
    });
    return (await res.json()) as Json;
  };
  return { db, domain: config.domain, get };
}

/** What every user sees, against what the earlier server was answered. */
async function checkUsers(dbPath: string, info: FixtureInfo) {
  const { db, domain, get } = clientOf(dbPath, info);
  try {
    for (const user of info.users) {
      const me = canonical(user.actor);
      // Conversations: each one the earlier server took, under the canonical id.
      const list = items(await get(user, "/api/me/dms?limit=100"));
      const listed = new Map(
        list.map((c) => [canonical(String((c.participants as string[])[1])), String(c.id)]),
      );
      for (const peer of info.expected.conversations[me] ?? []) {
        expect({ me, peer, dmId: listed.get(peer) }).toEqual({
          me,
          peer,
          dmId: deriveDmId(me, peer),
        });
      }
      // History: every message of the thread, in either local inbox, by its author.
      const { inbox } = info.expected;
      const peers = new Set(Object.keys(inbox[me] ?? {}));
      for (const [owner, from] of Object.entries(inbox))
        if (from[me] !== undefined) peers.add(owner);
      for (const peer of peers) {
        const page = await get(user, `/api/dms/${deriveDmId(me, peer)}/messages?limit=100`);
        const authors = items(page).map((m) => canonical(String(m.author)));
        const sent = [
          ...Array(inbox[me]?.[peer] ?? 0).fill(peer),
          ...Array(inbox[peer]?.[me] ?? 0).fill(me),
        ];
        expect({ me, peer, authors: authors.sort() }).toEqual({ me, peer, authors: sent.sort() });
      }
      // Groups and roles.
      const mine = JSON.stringify(await get(user, "/api/me/groups"));
      for (const [groupId, roles] of Object.entries(info.expected.roles)) {
        if (roles[me] === undefined) continue;
        expect(mine).toContain(groupId);
        const members = items(await get(user, `/api/groups/${groupId}/members?limit=100`));
        const seen = Object.fromEntries(members.map((m) => [canonical(String(m.user)), m.role]));
        // A guest whose creation was answered 500 was stored all the same.
        const unanswered = info.log.some((l) => /\/guest as -: 500/.test(l));
        const extra = Object.entries(seen).filter(([actor]) => roles[actor] === undefined);
        expect(extra.map(([, role]) => role)).toEqual(unanswered ? ["guest"] : []);
        expect(
          Object.fromEntries(Object.entries(seen).filter(([a]) => roles[a] !== undefined)),
        ).toEqual(roles);
      }
      // Contacts, privacy lists and read markers answer, in the canonical spelling.
      for (const path of ["/api/me/contacts", "/api/me/privacy", "/api/me/read-markers"]) {
        const body = JSON.stringify(await get(user, path));
        expect(otherSpellingsIn(body, domain)).toEqual([]);
      }
    }
  } finally {
    db.sqlite.close();
  }
}

/** Actors in `text` spelled otherwise than canonically, of `domain`. */
function otherSpellingsIn(text: string, domain: string): string[] {
  const found = text.match(/[\w.-]+@[^\s"@/]+/g) ?? [];
  return found.filter((a) => {
    const c = canonicalActor(a);
    return c !== a && c?.endsWith(`@${domain}`);
  });
}

/**
 * Each owner's conversations, by canonical counterparty, and whether one of its
 * rows holds a preview: what a merge of pointers must keep.
 */
function conversations(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .query<{ owner: string; counterparty: string; preview: number }, []>(
        "SELECT owner, counterparty, last_sent_message IS NOT NULL AS preview FROM dm_conversations",
      )
      .all();
    const kept = new Map<string, boolean>();
    for (const r of rows) {
      const key = `${r.owner} ${canonicalActor(r.counterparty) ?? r.counterparty}`;
      kept.set(key, (kept.get(key) ?? false) || r.preview === 1);
    }
    return [...kept].map(([k, preview]) => `${k}${preview ? " with preview" : ""}`).sort();
  } finally {
    db.close();
  }
}

/** The tally of `dbPath`, as the earlier server left it. */
function tallyOf(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return tally(db);
  } finally {
    db.close();
  }
}

/**
 * `after` has `before`'s counts for every table both have. Not `dm_conversations`:
 * one owner's pointers to one thread under ids made from different spellings become
 * one, so its rows are compared by {@link conversations}.
 */
function expectSameCounts(before: Map<string, number>, after: Map<string, number>) {
  const tables = new Set([...after.keys()].map((k) => k.slice(0, k.indexOf(" "))));
  tables.delete("dm_conversations");
  const common = [...before].filter(([k]) => tables.has(k.slice(0, k.indexOf(" "))));
  const lost = common
    .filter(([k, n]) => after.get(k) !== n)
    .map(([k, n]) => `${k}: ${n} -> ${after.get(k)}`);
  expect(lost).toEqual([]);
}

describe.each(fixtures().map((f) => [f.label, f] as const))("%s", (label, info) => {
  test(
    "boots, rewrites every spelling of DOMAIN, and every user finds all it had",
    async () => {
      const dbPath = join(tmp(), `${label}.sqlite`);
      writeFixture(label, dbPath);
      const before = tallyOf(dbPath);
      const threads = conversations(dbPath);
      const out = await bootOnce(dbPath, info.domain, join(tmp(), `${label}.d`));
      expect(out).not.toContain("⚠");

      const domain = canonical(`x@${info.domain}`).slice(2);
      const db = new Database(dbPath, { readonly: true });
      const left = otherSpellings(db, domain);
      db.close();
      expect(left).toEqual([]);
      expectSameCounts(before, tallyOf(dbPath));
      expect(conversations(dbPath)).toEqual(threads);
      await checkUsers(dbPath, info);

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
