/**
 * What the upgrade tests check of a database a server of an earlier version stored
 * under a DOMAIN written otherwise, once this tree's server has booted on it
 * (`domain-spellings-upgrade.test.ts`, `domain-spellings-kill.test.ts`).
 */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { canonicalActor, deriveDmId, sign } from "@forumall/shared";

import { createApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { openDb } from "../../src/db/index.ts";
import { InMemoryNonceStore } from "../../src/provider/nonce-store.ts";
import type { FixtureInfo } from "../fixtures/domain-spellings/generate.ts";
import { otherSpellings, tally } from "./domain-fixtures.ts";

export const canonical = (actor: string) => {
  const c = canonicalActor(actor);
  if (c === null) throw new Error(`not an actor: ${actor}`);
  return c;
};

type Json = Record<string, unknown>;
const items = (body: Json, key = "items") => body[key] as Json[];

/** A client of the upgraded database, in this process. */
function clientOf(dbPath: string, info: FixtureInfo, dataDir: string) {
  const config = loadConfig({ DOMAIN: info.domain, DB_PATH: dbPath, DATA_DIR: dataDir });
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
export async function checkUsers(dbPath: string, info: FixtureInfo, dataDir: string) {
  const { db, domain, get } = clientOf(dbPath, info, dataDir);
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
export function conversations(dbPath: string): string[] {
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
export function tallyOf(dbPath: string) {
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
export function expectSameCounts(before: Map<string, number>, after: Map<string, number>) {
  const tables = new Set([...after.keys()].map((k) => k.slice(0, k.indexOf(" "))));
  tables.delete("dm_conversations");
  const common = [...before].filter(([k]) => tables.has(k.slice(0, k.indexOf(" "))));
  const lost = common
    .filter(([k, n]) => after.get(k) !== n)
    .map(([k, n]) => `${k}: ${n} -> ${after.get(k)}`);
  expect(lost).toEqual([]);
}

/** What {@link expectUpgraded} compares with: the database as the earlier server left it. */
export interface Stored {
  readonly tally: Map<string, number>;
  readonly threads: string[];
}

/** Reads `dbPath` before this tree's server boots on it. */
export function stored(dbPath: string): Stored {
  return { tally: tallyOf(dbPath), threads: conversations(dbPath) };
}

/**
 * `dbPath`, once this tree's server has booted on it, holds no other spelling of
 * DOMAIN, has lost no row and given none to another actor, keeps every conversation
 * (and its preview), and every user finds all it had.
 */
export async function expectUpgraded(
  dbPath: string,
  info: FixtureInfo,
  before: Stored,
  dataDir: string,
): Promise<void> {
  const domain = canonical(`x@${info.domain}`).slice(2);
  const db = new Database(dbPath, { readonly: true });
  const left = otherSpellings(db, domain);
  db.close();
  expect(left).toEqual([]);
  expectSameCounts(before.tally, tallyOf(dbPath));
  expect(conversations(dbPath)).toEqual(before.threads);
  await checkUsers(dbPath, info, dataDir);
}
