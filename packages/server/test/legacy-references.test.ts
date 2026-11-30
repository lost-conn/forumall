/**
 * References stored before creates checked them (§5.3, §7.2): a bad local id
 * (the web client's unsent `optimistic:…` parent), a bad `provider`, or no JSON
 * object at all. Every read of such a row — and of the rows around it — works and
 * serves the message without the reference, so no answer violates the schema;
 * migration 0045 converts those only their `provider`'s spelling (or a null one)
 * makes unusable, and removes the rest from storage. A create is still checked strictly.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, deriveDmId } from "@forumall/shared";

import { migrate } from "../src/db/migrate.ts";
import { encodeMessageCursor } from "../src/provider/messages.ts";
import { at } from "./helpers/at.ts";
import {
  type Booted,
  type Signer,
  type WsClient,
  boot as bootIn,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const MIGRATION = "0045_message_references";

const reply = { type: "reply", id: "msg_1" };
const named = (provider: unknown, extra: object = {}) =>
  JSON.stringify({ ...reply, provider, ...extra });

/**
 * Stored `reference` column values no create accepts, and what migration 0045
 * makes of each in a DM or a pointer (`null`: it is removed).
 */
const BAD: [name: string, json: string, migrated: object | null][] = [
  ["an optimistic id", JSON.stringify({ type: "reply", id: "optimistic:cmsg_1" }), null],
  ["an overlong id", JSON.stringify({ type: "reply", id: "x".repeat(129) }), null],
  ["no id", JSON.stringify({ type: "reply" }), null],
  [
    "a URL provider",
    JSON.stringify({ type: "reply", id: "msg_1", provider: "https://b.test" }),
    null,
  ],
  ["an uppercase provider", named("B.TEST"), { ...reply, provider: "b.test" }],
  ["a default-port provider", named("b.test:443"), { ...reply, provider: "b.test" }],
  ["a trailing-dot provider", named("b.test."), { ...reply, provider: "b.test" }],
  [
    "a provider misspelt in every way, beside another field",
    named(" B.Test.:08443 ", { note: "n" }),
    { ...reply, provider: "b.test:8443", note: "n" },
  ],
  ["this provider misspelt", named("PROVIDERA.TEST"), { ...reply, provider: "providera.test" }],
  ["a null provider", named(null, { note: "n" }), { ...reply, note: "n" }],
  ["an empty provider", named(""), null],
  ["an unparseable provider", named("B.TEST:65536"), null],
  ["an IPv6 provider", named("[::1]:443"), null],
  ["a misspelt provider and a bad id", named("B.TEST", { id: "optimistic:cmsg_1" }), null],
  ["a null provider and a bad id", named(null, { id: "optimistic:cmsg_1" }), null],
  ["no type", JSON.stringify({ id: "msg_1" }), null],
  ["an empty type", JSON.stringify({ type: "", id: "msg_1" }), null],
  ["a non-string type", JSON.stringify({ type: 7, id: "msg_1" }), null],
  ["a list", "[]", null],
  ["null", "null", null],
  ["a non-string provider", JSON.stringify({ type: "reply", id: "msg_1", provider: 7 }), null],
  ["a non-object", '"msg_1"', null],
  ["no JSON", "{", null],
];

/** The JSON value in `column`; a column that holds no JSON stands for that string. */
function columnValue(column: string): unknown {
  return column === "{" ? column : JSON.parse(column);
}

let tmp: string;
const booted: Booted[] = [];
const clients: WsClient[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-legacy-ref-"));
});
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  for (const b of booted.splice(0)) b.server.stop(true);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function boot(): Booted {
  const b = bootIn(tmp, crypto.randomUUID());
  booted.push(b);
  return b;
}

const content = { mime: "text/plain", text: "hi" };

async function json<T>(res: Response, status = 200): Promise<T> {
  expect(res.status).toBe(status);
  return (await res.json()) as T;
}

type Page = { items: Message[] };
type Listing = { items: { lastMessage: Message }[] };

async function connect(b: Booted, who: Signer): Promise<WsClient> {
  const ws = await connectAuthenticated(b, who);
  clients.push(ws);
  return ws;
}

/** Resume `scope` from its start: the connection and its first `n` replayed messages. */
async function resume(b: Booted, who: Signer, scope: string, type: string, n: number) {
  const ws = await connect(b, who);
  ws.send({
    id: "sub",
    type: "subscribe",
    data: { channels: [scope], since: { [scope]: encodeMessageCursor(0) } },
  });
  const messages: Message[] = [];
  while (messages.length < n) {
    const frame = await ws.ofType(type);
    messages.push((frame.data as { message: Message }).message);
  }
  return { ws, messages };
}

/** A conversation alice → bob: a message, a reply to it, and one with `reference` as stored. */
async function dmWithLegacyReply(reference: string) {
  const b = boot();
  const alice = await registerUserWithKey(b, "alice");
  const bob = await registerUserWithKey(b, "bob");
  const dmId = deriveDmId(alice.actor, bob.actor);
  const send = async (clientMessageId: string, ref?: object) =>
    json<Message>(
      await signedReq(b, alice, "POST", `/api/federation/dms/${dmId}/messages`, {
        clientMessageId,
        content,
        ...(ref ? { reference: ref } : {}),
      }),
      201,
    );
  const parent = await send("parent");
  const good = await send("good", { type: "reply", id: parent.id });
  const bad = await send("bad");
  b.db.sqlite.query("UPDATE dm_messages SET reference = ? WHERE id = ?").run(reference, bad.id);
  return { b, alice, bob, dmId, parent, good, bad };
}

/** alice's channel: a message, a reply to it, and one with `reference` as stored. */
async function channelWithLegacyReply(referenceTo: (parentId: string) => string) {
  const b = boot();
  const alice = await registerUserWithKey(b, "alice");
  const ids = await makeGroupChannel(b, alice);
  const path = `/api/groups/${ids.groupId}/channels/${ids.channelId}/messages`;
  const post = async (body: object) =>
    json<Message>(await signedReq(b, alice, "POST", path, body), 201);
  const parent = await post({ content });
  const reply = { type: "reply", id: parent.id };
  const good = await post({ content, reference: reply });
  const bad = await post({ content, reference: reply, clientMessageId: "cm_bad" });
  b.db.sqlite
    .query("UPDATE messages SET reference = ? WHERE id = ?")
    .run(referenceTo(parent.id), bad.id);
  return { b, alice, ids, path, parent, good, bad };
}

function expectNoReference(message: Message): void {
  expect("reference" in message).toBe(false);
}

/** `bad` is among `items` without a `reference`, and `good` kept its own. */
function expectRead(items: Message[], bad: string, good: string, parent: string): void {
  const find = (id: string) =>
    at(
      items.filter((m) => m.id === id),
      0,
    );
  expectNoReference(find(bad));
  expect(find(good).reference).toEqual({ type: "reply", id: parent });
}

/** Run migration 0045 as an upgrade of a database that predates it. */
function upgrade(b: Booted): void {
  b.db.sqlite.query("DELETE FROM _migrations WHERE id = ?").run(MIGRATION);
  expect(migrate(b.db)).toEqual([MIGRATION]);
}

describe.each(BAD)("a stored reference with %s", (_name, reference, migrated) => {
  test("DM: every read, echo and event serves the message without it", async () => {
    const { b, alice, bob, dmId, parent, good, bad } = await dmWithLegacyReply(reference);
    for (const who of [alice, bob]) {
      const page = await json<Page>(await signedReq(b, who, "GET", `/api/dms/${dmId}/messages`));
      expectRead(page.items, bad.id, good.id, parent.id);
    }
    const list = await json<Listing>(await signedReq(b, bob, "GET", "/api/me/dms"));
    const last = at(list.items, 0).lastMessage;
    expect(last.id).toBe(bad.id);
    expectNoReference(last);

    const listing = (id: string) =>
      signedReq(b, bob, "GET", `/api/dms/${dmId}/messages/${id}/replies`);
    const replies = await json<Page>(await listing(parent.id));
    expect(replies.items.map((m) => m.id)).toEqual([good.id]);
    for (const id of ["optimistic:cmsg_1", "msg_1"]) {
      for (const m of (await json<Page>(await listing(id))).items) expectNoReference(m);
    }

    const { ws, messages } = await resume(b, bob, dmId, "dm.message", 3);
    expectRead(messages, bad.id, good.id, parent.id);

    const sendPath = `/api/federation/dms/${dmId}/messages`;
    const repeat = { clientMessageId: "bad", content };
    expectNoReference(await json<Message>(await signedReq(b, alice, "POST", sendPath, repeat)));
    const path = `${sendPath}/${bad.id}`;
    expectNoReference(await json<Message>(await signedReq(b, alice, "PATCH", path, { content })));
    expect((await signedReq(b, alice, "DELETE", path)).status).toBe(204);
    for (const _ of ["edit", "delete"]) {
      const frame = await ws.ofType("dm.message");
      expectNoReference((frame.data as { message: Message }).message);
    }
  });

  test("channel: every read, echo and event serves the message without it", async () => {
    const { b, alice, ids, path, parent, good, bad } = await channelWithLegacyReply(
      () => reference,
    );
    for (const url of [path, `${path}/${parent.id}/replies`]) {
      const page = await json<Page>(await signedReq(b, alice, "GET", url));
      expectRead(page.items, bad.id, good.id, parent.id);
    }
    const { ws, messages } = await resume(b, alice, ids.channelId, "message.created", 3);
    expectRead(messages, bad.id, good.id, parent.id);
    const repeat = { content, clientMessageId: "cm_bad" };
    expectNoReference(await json<Message>(await signedReq(b, alice, "POST", path, repeat)));
    expectNoReference(
      await json<Message>(await signedReq(b, alice, "PATCH", `${path}/${bad.id}`, { content })),
    );
    const frame = await ws.ofType("message.updated");
    expectNoReference((frame.data as { message: Message }).message);
  });

  test("a cached pointer preview: the list, the PUT and dm.conversation serve it without", async () => {
    const b = boot();
    const alice = await registerUserWithKey(b, "alice");
    const path = `/api/me/dms/${deriveDmId(alice.actor, "bob@b.test")}`;
    const lastMessage: Message = {
      id: "msg_1",
      author: alice.actor,
      type: "message",
      content,
      attachments: [],
      createdAt: "2026-01-01T00:00:00Z",
      metadata: [],
    };
    const pointer = { with: "bob@b.test", lastMessage };
    expect((await signedReq(b, alice, "PUT", path, pointer)).status).toBe(200);
    b.db.sqlite
      .query("UPDATE dm_conversations SET last_sent_message = ?")
      .run(JSON.stringify({ ...lastMessage, reference: columnValue(reference) }));

    const listed = async () => {
      const list = await json<Listing>(await signedReq(b, alice, "GET", "/api/me/dms"));
      return at(list.items, 0).lastMessage;
    };
    expect(await listed()).toEqual(lastMessage);
    // A PUT without a preview answers, and emits, the stored one.
    const ws = await connect(b, alice);
    const put = await signedReq(b, alice, "PUT", path, { with: "bob@b.test" });
    expect((await json<{ lastMessage: Message }>(put)).lastMessage).toEqual(lastMessage);
    const event = (await ws.ofType("dm.conversation")).data as {
      conversation: { lastMessage: Message };
    };
    expect(event.conversation.lastMessage).toEqual(lastMessage);

    upgrade(b);
    const row = b.db.sqlite
      .query<{ m: string }, []>("SELECT last_sent_message AS m FROM dm_conversations")
      .get();
    const expected = migrated ? { ...lastMessage, reference: migrated } : lastMessage;
    expect(JSON.parse(row?.m ?? "null")).toEqual(expected);
    expect<unknown>(await listed()).toEqual(expected);
  });

  test("migration 0045 converts or removes it in a DM and leaves a valid one alone", async () => {
    const { b, good, bad, parent } = await dmWithLegacyReply(reference);
    upgrade(b);
    expect(JSON.parse(dmReference(b, bad.id) ?? "null")).toEqual(migrated);
    expect(JSON.parse(dmReference(b, good.id) ?? "null")).toEqual({
      type: "reply",
      id: parent.id,
    });
  });

  test("migration 0045 changes no other column, and nothing when run again", async () => {
    const { b, bad } = await dmWithLegacyReply(reference);
    setPreview(b, JSON.stringify({ id: "msg_2", reference: columnValue(reference) }));
    const before = tables(b);
    upgrade(b);
    const once = tables(b);
    const parsed = {
      dms: once.dms.map((row) =>
        row.id === bad.id ? { ...row, reference: JSON.parse(String(row.reference)) } : row,
      ),
      pointers: once.pointers.map((row) => ({
        ...row,
        last_sent_message: JSON.parse(String(row.last_sent_message)),
      })),
    };
    const preview = { id: "msg_2", ...(migrated ? { reference: migrated } : {}) };
    expect(parsed).toEqual({
      dms: before.dms.map((row) => (row.id === bad.id ? { ...row, reference: migrated } : row)),
      pointers: before.pointers.map((row) => ({ ...row, last_sent_message: preview })),
    });
    upgrade(b);
    expect(tables(b)).toEqual(once);
  });
});

/** Store `preview` as every conversation pointer's cached message. */
function setPreview(b: Booted, preview: string): void {
  b.db.sqlite.query("UPDATE dm_conversations SET last_sent_message = ?").run(preview);
}

/** Every column of every stored DM and conversation pointer. */
function tables(b: Booted) {
  type Row = Record<string, unknown>;
  const all = (table: string) =>
    b.db.sqlite.query<Row, []>(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const rows = { dms: all("dm_messages"), pointers: all("dm_conversations") };
  expect(rows.dms.length).toBeGreaterThan(0);
  expect(rows.pointers.length).toBeGreaterThan(0);
  return rows;
}

/** The `reference` column of a stored DM. */
function dmReference(b: Booted, id: string): string | null | undefined {
  return b.db.sqlite
    .query<{ reference: string | null }, [string]>("SELECT reference FROM dm_messages WHERE id = ?")
    .get(id)?.reference;
}

describe("migration 0045", () => {
  const channelRow = (b: Booted, id: string) =>
    b.db.sqlite
      .query<{ reference: string | null; reply_to: string | null }, [string]>(
        "SELECT reference, reply_to FROM messages WHERE id = ?",
      )
      .get(id);

  test("channel: a bad id is removed, with its reply_to", async () => {
    const { b, bad } = await channelWithLegacyReply(() =>
      JSON.stringify({ type: "reply", id: "optimistic:x" }),
    );
    upgrade(b);
    expect(channelRow(b, bad.id)).toEqual({ reference: null, reply_to: null });
  });

  test("channel: a bad provider is removed and the reply keeps its parent, always held here (§7.2)", async () => {
    const { b, alice, path, bad, parent } = await channelWithLegacyReply((id) =>
      JSON.stringify({ type: "reply", id, provider: "https://b.test" }),
    );
    upgrade(b);
    const reference = { type: "reply", id: parent.id };
    expect(channelRow(b, bad.id)).toEqual({
      reference: JSON.stringify(reference),
      reply_to: parent.id,
    });
    const page = await json<Page>(await signedReq(b, alice, "GET", path));
    expect(page.items.find((m) => m.id === bad.id)?.reference).toEqual(reference);
  });

  test("channel: a bad type is removed, with its reply_to", async () => {
    for (const type of [undefined, "", 7]) {
      const { b, bad } = await channelWithLegacyReply((id) => JSON.stringify({ type, id }));
      upgrade(b);
      expect(channelRow(b, bad.id)).toEqual({ reference: null, reply_to: null });
    }
  });

  test("channel: a provider in any spelling, or null, is removed and the rest kept", async () => {
    for (const provider of ["B.TEST", "providera.test.", null]) {
      const { b, bad, parent } = await channelWithLegacyReply((id) =>
        JSON.stringify({ type: "reply", id, provider, note: "n" }),
      );
      upgrade(b);
      expect(channelRow(b, bad.id)).toEqual({
        reference: JSON.stringify({ type: "reply", id: parent.id, note: "n" }),
        reply_to: parent.id,
      });
    }
  });

  test("a cached pointer that is unparseable or has no reference is left as stored", async () => {
    const { b } = await dmWithLegacyReply("{");
    for (const stored of ["{", "", "null", "7", '"msg_1"', "[]", '{ "id": "msg_2" }']) {
      setPreview(b, stored);
      const before = tables(b).pointers;
      upgrade(b);
      expect(tables(b).pointers).toEqual(before);
    }
  });

  test("a valid DM or pointer reference naming a provider is kept, this provider's own included", async () => {
    for (const provider of ["b.test:8443", "providera.test"]) {
      const reference = { type: "reply", id: "msg_1", provider };
      const { b, bad } = await dmWithLegacyReply(JSON.stringify(reference));
      const preview = JSON.stringify({ id: "msg_2", reference });
      b.db.sqlite.query("UPDATE dm_conversations SET last_sent_message = ?").run(preview);
      upgrade(b);
      expect(dmReference(b, bad.id)).toBe(JSON.stringify(reference));
      const row = b.db.sqlite
        .query<{ m: string }, []>("SELECT last_sent_message AS m FROM dm_conversations")
        .get();
      expect(row?.m).toBe(preview);
    }
  });
});

test("creates stay strict: a bad id or provider is a 400 for a DM and a channel message", async () => {
  const b = boot();
  const alice = await registerUserWithKey(b, "alice");
  const bob = await registerUserWithKey(b, "bob");
  const ids = await makeGroupChannel(b, alice);
  const paths = [
    `/api/federation/dms/${deriveDmId(alice.actor, bob.actor)}/messages`,
    `/api/groups/${ids.groupId}/channels/${ids.channelId}/messages`,
  ];
  for (const [i, [, reference]] of BAD.entries()) {
    const body = { clientMessageId: `cm_${i}`, content, reference: columnValue(reference) };
    for (const path of paths) {
      expect((await signedReq(b, alice, "POST", path, body)).status).toBe(400);
    }
  }
});
