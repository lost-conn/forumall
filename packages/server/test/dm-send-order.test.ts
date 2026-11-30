/**
 * The order of checks on a DM send (§7.4, which applies §7.1's idempotency and
 * order): before the `clientMessageId` duplicate lookup only the signature, a
 * JSON-object body, a valid `clientMessageId`, and what finds the conversation
 * (`to`, `{dmId}`, the local recipient). A retry of a stored message is answered
 * `200` with it as it now stands, whatever the rest of its body holds; the same
 * body under a fresh key is a `400`. Neither stores or fans out anything.
 *
 * Every test runs for a sender on the receiving provider and for one on another.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, deriveDmId } from "@forumall/shared";

import {
  type FedUser,
  connectTo,
  registerOn,
  signedRawTo,
  signedTo,
} from "./helpers/federation-users.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-order-"));
});

const open: Federation[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.stop();
  rmSync(tmp, { recursive: true, force: true });
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-order-"));
});

const content = { mime: "text/plain", text: "hi" };

function post(p: Provider, from: FedUser, dmId: string, body: unknown): Promise<Response> {
  return signedTo(p, from, "POST", `/api/federation/dms/${dmId}/messages`, body);
}

/** Status and parsed body of an answer, for comparing two answers whole. */
async function answer(res: Response): Promise<{ status: number; body: unknown }> {
  return { status: res.status, body: await res.json() };
}

/** Assert a `400 bad_request`; `label` names the case on failure. */
async function expectBadRequest(label: string, res: Response): Promise<void> {
  const { status, body } = await answer(res);
  expect({ label, status, code: (body as { errorCode?: string }).errorCode }).toEqual({
    label,
    status: 400,
    code: "bad_request",
  });
}

/** Everything a DM send may write on `p`: inbox rows and conversation pointers. */
function stored(p: Provider): unknown {
  return {
    messages: p.db.sqlite.query("SELECT * FROM dm_messages ORDER BY id").all(),
    pointers: p.db.sqlite.query("SELECT * FROM dm_conversations ORDER BY owner, dm_id").all(),
  };
}

/** alice (on `from`) has sent bob (on b) the message keyed `dup`. */
async function delivered(from: "a" | "b") {
  const fed = startFederation(tmp);
  open.push(fed);
  const { b } = fed;
  const alice = await registerOn(fed[from], "alice");
  const bob = await registerOn(b, "bob");
  const dmId = deriveDmId(alice.actor, bob.actor);
  const send = (clientMessageId: string, fields: object) =>
    post(b, alice, dmId, { clientMessageId, to: bob.actor, ...fields });
  const res = await send("dup", { content });
  expect(res.status).toBe(201);
  return { fed, b, alice, bob, dmId, send, first: (await res.json()) as Message };
}

/**
 * Connect bob, and alice subscribed to the conversation. The returned check
 * sends one more message and asserts it is the first DM event either receives,
 * so nothing was fanned out since.
 */
async function watchFanOut({ b, alice, bob, dmId, send }: Awaited<ReturnType<typeof delivered>>) {
  const conns = [await connectTo(b, bob), await connectTo(b, alice)] as const;
  conns[1].send({ id: "sub", type: "subscribe", data: { channels: [dmId] } });
  await conns[1].ofType("subscribed");
  return async () => {
    const res = await send("sentinel", { content });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as Message;
    for (const conn of conns) {
      const event = await conn.next((f) => f.type.startsWith("dm."));
      expect(event).toMatchObject({ type: "dm.message", data: { message: { id } } });
      conn.close();
    }
  };
}

const attachment = {
  id: "att_1",
  mime: "image/png",
  url: "https://cdn.elsewhere.test/att_1.png",
  size: 1,
};
const withAttachment = (fields: object) => ({
  content,
  attachments: [{ ...attachment, ...fields }],
});
const withReference = (fields: object) => ({
  content,
  reference: { type: "reply", id: "msg_1", ...fields },
});

/** Bodies (beside `clientMessageId` and `to`) that a new DM is refused for. */
const BAD_FIELDS: Record<string, object> = {
  "no content": {},
  "content null": { content: null },
  "content a string": { content: "hi" },
  "content without text": { content: { mime: "text/plain" } },
  "content.text not a string": { content: { mime: "text/plain", text: 1 } },
  "content without mime": { content: { text: "hi" } },
  "content.mime malformed": { content: { mime: "plain", text: "hi" } },
  "attachments null": { content, attachments: null },
  "attachments not a list": { content, attachments: attachment },
  "attachment not an object": { content, attachments: ["att_1"] },
  "attachment.id empty": withAttachment({ id: "" }),
  "attachment.mime malformed": withAttachment({ mime: "png" }),
  "attachment.url not https": withAttachment({ url: "http://cdn.elsewhere.test/att_1.png" }),
  "attachment.size negative": withAttachment({ size: -1 }),
  "attachment.width fractional": withAttachment({ width: 1.5 }),
  "attachment.expiresAt not a string": withAttachment({ expiresAt: 1 }),
  "attachment.thumbnail nested": withAttachment({
    thumbnail: { ...attachment, thumbnail: attachment },
  }),
  "attachment naming an upload that is not here (§5.8)": withAttachment({
    url: "https://b.test/api/media/att_1",
  }),
  "mentions null": { content, mentions: null },
  "mentions not a list": { content, mentions: "bob@b.test" },
  "mention not an actor": { content, mentions: ["bob"] },
  "mention's handle over 32 characters": { content, mentions: [`${"a".repeat(33)}@b.test`] },
  "mention not canonical": { content, mentions: ["bob@b.test:443"] },
  "reference null": { content, reference: null },
  "reference not an object": { content, reference: "msg_1" },
  "reference without id": { content, reference: { type: "reply" } },
  "reference.id malformed": withReference({ id: "msg/1" }),
  "reference.id over 128 characters": withReference({ id: "m".repeat(129) }),
  "reference without type": { content, reference: { id: "msg_1" } },
  "reference.type empty": withReference({ type: "" }),
  "reference.type not reply": withReference({ type: "message" }),
  "reference.provider malformed": withReference({ provider: "B.TEST" }),
  "reference.provider not canonical": withReference({ provider: "b.test." }),
  "reference.provider not a participant's": withReference({ provider: "c.test" }),
  "reference to no message here": withReference({ id: "msg_missing" }),
};

/** Bad values of the fields checked before the lookup; `undefined` is absent. */
const BAD_KEYS: Record<string, object> = {
  "clientMessageId absent": { clientMessageId: undefined },
  "clientMessageId null": { clientMessageId: null },
  "clientMessageId empty": { clientMessageId: "" },
  "clientMessageId a number": { clientMessageId: 1 },
  "to null": { to: null },
  "to not an actor": { to: "bob" },
  "to not canonical": { to: "bob@b.test:443" },
  "to on another provider": { to: "bob@a.test" },
  "to no user here": { to: "nobody@b.test" },
};

const CREATE_PATHS: [path: string, from: "a" | "b"][] = [
  ["local send", "b"],
  ["ingest from another provider", "a"],
];

describe.each(CREATE_PATHS)("the order of checks on a DM send: %s (§7.1, §7.4)", (_path, from) => {
  test("a new send with any bad field is a 400, nothing stored or fanned out", async () => {
    const ctx = await delivered(from);
    const assertNoFanOut = await watchFanOut(ctx);
    const before = stored(ctx.b);
    for (const [label, fields] of Object.entries(BAD_FIELDS)) {
      await expectBadRequest(label, await ctx.send("new", fields));
    }
    expect(stored(ctx.b)).toEqual(before);
    await assertNoFanOut();

    // A refused send leaves its key unused.
    expect((await ctx.send("new", { content })).status).toBe(201);
  });

  test("a retry with any bad field is a 200 with the stored message, nothing stored or fanned out", async () => {
    const ctx = await delivered(from);
    const assertNoFanOut = await watchFanOut(ctx);
    const before = stored(ctx.b);
    for (const [label, fields] of Object.entries(BAD_FIELDS)) {
      const got = await answer(await ctx.send("dup", fields));
      expect({ label, ...got }).toEqual({ label, status: 200, body: ctx.first });
    }
    // Without `to` too (the recipient is found by searching).
    const search = { clientMessageId: "dup", reference: null };
    expect(await answer(await post(ctx.b, ctx.alice, ctx.dmId, search))).toEqual({
      status: 200,
      body: ctx.first,
    });
    expect(stored(ctx.b)).toEqual(before);
    await assertNoFanOut();
  });

  test("the attachment rule for local authors applies to a new send, not a retry (§5.8)", async () => {
    const { send, first } = await delivered(from);
    // Hosted elsewhere: only a local author must upload here.
    expect((await send("new", withAttachment({}))).status).toBe(from === "b" ? 400 : 201);
    expect(await answer(await send("dup", withAttachment({})))).toEqual({
      status: 200,
      body: first,
    });
  });

  test("a retry with a bad body gets the message as it now stands: edited, then deleted", async () => {
    const { b, alice, dmId, send, first } = await delivered(from);
    const target = `/api/federation/dms/${dmId}/messages/${first.id}`;
    const edited = { mime: "text/plain", text: "edited" };
    expect((await signedTo(b, alice, "PATCH", target, { content: edited })).status).toBe(200);
    const afterEdit = await answer(await send("dup", { content: null }));
    expect(afterEdit).toMatchObject({
      status: 200,
      body: { id: first.id, clientMessageId: "dup", content: edited },
    });

    expect((await signedTo(b, alice, "DELETE", target)).status).toBe(204);
    const afterDelete = await answer(await send("dup", { content: null }));
    expect(afterDelete).toMatchObject({
      status: 200,
      body: { id: first.id, clientMessageId: "dup", deletedAt: expect.any(String) },
    });
  });

  test("fields a DM does not have, `type` included, are ignored on a new send and a retry", async () => {
    const { send, first } = await delivered(from);
    const ignored = { type: 5, title: 1, cover: "att_none", tags: "x", metadata: "x" };
    const made = await answer(await send("new", { content, ...ignored }));
    expect(made).toMatchObject({ status: 201, body: { type: "message" } });
    expect(made.body).not.toHaveProperty("title");
    expect(await answer(await send("dup", { content, ...ignored, type: "poll" }))).toEqual({
      status: 200,
      body: first,
    });
  });

  test("a body that is not a JSON object is a 400 before the lookup", async () => {
    const ctx = await delivered(from);
    const assertNoFanOut = await watchFanOut(ctx);
    const before = stored(ctx.b);
    const target = `/api/federation/dms/${ctx.dmId}/messages`;
    for (const raw of [undefined, "", "{", "null", "[]", '"dup"', "1", "true"]) {
      const res = await signedRawTo(ctx.b, ctx.alice, "POST", target, raw);
      await expectBadRequest(String(raw), res);
    }
    expect(stored(ctx.b)).toEqual(before);
    await assertNoFanOut();
  });

  test("a bad clientMessageId, to or {dmId} is a 400 before the lookup", async () => {
    const ctx = await delivered(from);
    const { b, alice, bob, dmId } = ctx;
    const carol = await registerOn(b, "carol");
    const assertNoFanOut = await watchFanOut(ctx);
    const before = stored(b);
    const good = { clientMessageId: "dup", to: bob.actor, content };
    for (const [label, bad] of Object.entries(BAD_KEYS)) {
      await expectBadRequest(label, await post(b, alice, dmId, { ...good, ...bad }));
    }
    // A local `to` the dmId does not derive from, and dmIds of other pairs.
    await expectBadRequest(
      "to another user",
      await post(b, alice, dmId, { ...good, to: carol.actor }),
    );
    for (const other of [deriveDmId(bob.actor, carol.actor), `dm_${"a".repeat(64)}`]) {
      const { to: _, ...noTo } = good;
      await expectBadRequest("dmId with to", await post(b, alice, other, good));
      await expectBadRequest("dmId without to", await post(b, alice, other, noTo));
    }
    expect(stored(b)).toEqual(before);
    await assertNoFanOut();
  });

  test("a non-participant gets the same answer for a used key as for an unused one", async () => {
    const { fed, b, bob, alice, dmId } = await delivered(from);
    const before = stored(b);
    for (const carol of [await registerOn(b, "carol"), await registerOn(fed.a, "carol")]) {
      for (const to of [undefined, bob.actor, alice.actor]) {
        for (const fields of [{ content }, { content: null }, withReference({ id: "msg/1" })]) {
          const body = (clientMessageId: string) => ({ clientMessageId, to, ...fields });
          const used = await answer(await post(b, carol, dmId, body("dup")));
          expect(used.status).toBe(400);
          expect(used).toEqual(await answer(await post(b, carol, dmId, body("unused"))));
        }
      }
    }
    expect(stored(b)).toEqual(before);
  });

  test("the key is the author's and the conversation's: reusing it elsewhere is a new send", async () => {
    const { fed, b, alice, bob, dmId, first } = await delivered(from);
    const carol = await registerOn(fed[from], "carol");
    const dave = await registerOn(b, "dave");
    // Another author to bob; alice to another recipient.
    const others: [FedUser, FedUser][] = [
      [carol, bob],
      [alice, dave],
    ];
    // The other participant, in the same conversation, where alice's inbox is here.
    if (from === "b") others.push([bob, alice]);
    for (const [author, to] of others) {
      const id = deriveDmId(author.actor, to.actor);
      const send = (clientMessageId: string, fields: object) =>
        post(b, author, id, { clientMessageId, to: to.actor, ...fields });
      for (const fields of [{ content: null }, withReference({ id: "msg/1" })]) {
        const used = await answer(await send("dup", fields));
        expect(used.status).toBe(400);
        expect(used).toEqual(await answer(await send("unused", fields)));
      }

      const made = await send("dup", { content });
      expect(made.status).toBe(201);
      const message = (await made.json()) as Message;
      expect(message.author).toBe(author.actor);
      expect(message.id).not.toBe(first.id);
    }
    // Where alice's inbox is elsewhere, bob's own send here finds no recipient.
    if (from === "a") {
      const send = async (clientMessageId: string) =>
        answer(await post(b, bob, dmId, { clientMessageId, to: alice.actor, content }));
      const used = await send("dup");
      expect(used.status).toBe(400);
      expect(used).toEqual(await send("unused"));
    }
  });
});
