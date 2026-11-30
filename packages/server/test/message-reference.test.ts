/**
 * `reference.provider` (§2.2, §7.1, §7.2): a reference may name the provider
 * holding the referenced message by canonical authority, absent meaning the
 * provider holding the message (or reaction) that carries it, and this
 * provider's own authority meaning exactly the same as absent.
 *
 *  - Channel replies: every message of a channel is held by the channel's
 *    provider, so a create (REST and WS) whose `reference.provider` names
 *    another provider, or is not canonical, is a `400` — at step 5, after the
 *    duplicate lookup, like the parent check. Naming the channel's own
 *    provider is accepted and stored as given.
 *  - Reactions: a reaction is stored with its message, so a served
 *    `Reaction.reference.provider`, if present, is this provider's authority;
 *    Forumall omits it (SHOULD). The channel `Reaction` is asserted in
 *    `reactions.test.ts`; the DM one — PUT answer, `dm.reaction` and the
 *    history aggregate — here.
 *
 * DM replies naming another provider are `dm-replies.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Message,
  MessageSchema,
  ReactionSchema,
  WsDmReactionSchema,
  deriveDmId,
  rfc3339Timestamp,
} from "@forumall/shared";

import {
  type Booted,
  type Signer,
  boot as bootIn,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

let tmp: string;
const booted: Booted[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-msg-reference-"));
});
afterAll(() => {
  for (const b of booted) b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

function boot(name: string): Booted {
  const b = bootIn(tmp, name);
  booted.push(b);
  return b;
}

type Ids = { groupId: string; channelId: string };

const text = (t: string) => ({ mime: "text/plain", text: t });
const messagesPath = (ids: Ids) => `/api/groups/${ids.groupId}/channels/${ids.channelId}/messages`;

/** alice owns a channel holding one message, `parent`. */
async function channelWithParent(name: string) {
  const b = boot(name);
  const alice = await registerUserWithKey(b, "alice");
  const ids = await makeGroupChannel(b, alice);
  const res = await signedReq(b, alice, "POST", messagesPath(ids), { content: text("parent") });
  expect(res.status).toBe(201);
  const parent = MessageSchema.parse(await res.json());
  return { b, alice, ids, parent };
}

function post(b: Booted, who: Signer, ids: Ids, body: unknown): Promise<Response> {
  return signedReq(b, who, "POST", messagesPath(ids), body);
}

async function problem(res: Response): Promise<{ status: number; errorCode: string }> {
  return { status: res.status, errorCode: ((await res.json()) as { errorCode: string }).errorCode };
}

async function history(b: Booted, who: Signer, ids: Ids): Promise<Message[]> {
  const res = await signedReq(b, who, "GET", messagesPath(ids));
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: Message[] }).items;
}

describe("channel reply reference.provider (§7.2)", () => {
  test("REST: the channel's own provider is accepted and stored as given", async () => {
    const { b, alice, ids, parent } = await channelWithParent("ref-own");
    const reference = { type: "reply", id: parent.id, provider: b.config.domain };
    const res = await post(b, alice, ids, { content: text("reply"), reference });
    expect(res.status).toBe(201);
    expect(MessageSchema.parse(await res.json()).reference).toEqual(reference);
  });

  test("REST: another provider, or a non-canonical spelling of this one, is a 400 and nothing is stored", async () => {
    const { b, alice, ids, parent } = await channelWithParent("ref-other");
    const providers = [
      "elsewhere.test",
      `${b.config.domain}.`,
      `${b.config.domain}:443`,
      "PROVIDERA.TEST",
    ];
    for (const [i, provider] of providers.entries()) {
      const res = await post(b, alice, ids, {
        clientMessageId: `cm_${i}`,
        content: text("reply"),
        reference: { type: "reply", id: parent.id, provider },
      });
      expect(await problem(res)).toEqual({ status: 400, errorCode: "bad_request" });
    }
    expect((await history(b, alice, ids)).map((m) => m.id)).toEqual([parent.id]);
  });

  test("REST: the check is step 5, so a retry of a stored create gets the existing message", async () => {
    const { b, alice, ids, parent } = await channelWithParent("ref-dup");
    const first = await post(b, alice, ids, {
      clientMessageId: "cm_dup",
      content: text("reply"),
      reference: { type: "reply", id: parent.id },
    });
    expect(first.status).toBe(201);
    const stored = MessageSchema.parse(await first.json());
    const retry = await post(b, alice, ids, {
      clientMessageId: "cm_dup",
      content: text("reply"),
      reference: { type: "reply", id: parent.id, provider: "elsewhere.test" },
    });
    expect(retry.status).toBe(200);
    expect(MessageSchema.parse(await retry.json()).id).toBe(stored.id);
  });

  test("WS: another provider is a correlated bad_request", async () => {
    const { b, alice, ids, parent } = await channelWithParent("ref-ws");
    const conn = await connectAuthenticated(b, alice);
    conn.send({
      id: "cmd_ref",
      type: "message.create",
      ts: rfc3339Timestamp(),
      data: {
        ...ids,
        clientMessageId: "cm_ws",
        content: text("reply"),
        reference: { type: "reply", id: parent.id, provider: "elsewhere.test" },
      },
    });
    const err = await conn.next((f) => f.correlationId === "cmd_ref");
    expect(err.type).toBe("error");
    expect(err.data).toMatchObject({ code: "bad_request", status: 400 });
    expect((await history(b, alice, ids)).map((m) => m.id)).toEqual([parent.id]);
    conn.close();
  });
});

describe("served DM Reaction.reference (§7.1)", () => {
  test("names the message by id alone, on the PUT answer, dm.reaction and the history aggregate", async () => {
    const b = boot("ref-dm-reaction");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    const send = await signedReq(b, alice, "POST", `/api/federation/dms/${dmId}/messages`, {
      clientMessageId: "m1",
      content: text("hi bob"),
    });
    expect(send.status).toBe(201);
    const messageId = ((await send.json()) as { id: string }).id;
    const expected = { type: "message", id: messageId };

    const aliceConn = await connectAuthenticated(b, alice);
    const put = await signedReq(
      b,
      bob,
      "PUT",
      `/api/dms/${dmId}/messages/${messageId}/reactions/heart`,
    );
    expect(put.status).toBe(201);
    expect(ReactionSchema.parse(await put.json()).reference).toEqual(expected);

    const event = WsDmReactionSchema.parse(await aliceConn.ofType("dm.reaction"));
    expect(event.data.reaction?.reference).toEqual(expected);

    const read = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = ((await read.json()) as { items: (Message & { reactions?: unknown[] })[] }).items;
    const reactions = items.find((m) => m.id === messageId)?.reactions ?? [];
    expect(reactions.map((r) => ReactionSchema.parse(r).reference)).toEqual([expected]);
    aliceConn.close();
  });
});
