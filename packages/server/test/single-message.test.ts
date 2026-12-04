/**
 * The single-message reads (OFSCP §7.2 "A single message", §7.4 "Listing &
 * reading"; lost-conn/ofscp#60, Q103):
 *
 *  - `GET /api/groups/{groupId}/channels/{channelId}/messages/{messageId}` is an
 *    anonymous-reader route under the §11.3 read gate. It returns the message
 *    exactly as history lists it (a tombstone included), and `404` for a hidden
 *    or missing channel and for a message the channel does not hold: unknown,
 *    or another channel's, even in the same group.
 *  - `GET /api/dms/{dmId}/messages/{messageId}` is participant-only (`401`
 *    unsigned, the unknown-dmId `404` for a non-participant), returns the
 *    message as that provider's history lists it for the caller (reactions
 *    embedded, a tombstone included), and `404` for a message that view does
 *    not hold.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Channel, type Message, deriveDmId } from "@forumall/shared";

import { createMessage } from "../src/provider/messages.ts";
import { type FedUser, registerOn, signedTo } from "./helpers/federation-users.ts";
import {
  type App,
  type Signer,
  createGroup,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import { makeOfscpCompiler } from "./helpers/ofscp-schemas.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

const compile = makeOfscpCompiler();

/** Fail with Ajv's errors unless `body` validates against ofscp `message.json`. */
async function expectMessageSchema(body: unknown): Promise<void> {
  const validate = await compile("message.json");
  if (!validate(body)) throw new Error(`message.json: ${JSON.stringify(validate.errors)}`);
}

interface Page {
  readonly items: Message[];
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

const freshApp = useMembershipApp("single-message");

async function createChannel(app: App, owner: Signer, groupId: string, tier: string) {
  const res = await signedRequest(app, owner, "POST", `/api/groups/${groupId}/channels`, {
    type: "text",
    tier,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Channel;
}

describe("GET …/channels/{channelId}/messages/{messageId} (§7.2)", () => {
  test("an anonymous reader gets a public channel's message exactly as history lists it", async () => {
    const { app, config, db } = freshApp("anon");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, "public");
    const content = { text: "hello", mime: "text/plain" };
    const base = { channelId: channel.id, groupId: group.id, author: alice.actor };
    const parent = createMessage(db, config, { ...base, type: "message", content });
    createMessage(db, config, {
      ...base,
      type: "message",
      content,
      reference: { type: "reply", id: parent.message.id },
    });
    const path = `/api/groups/${group.id}/channels/${channel.id}/messages`;

    const res = await app.request(`${path}/${parent.message.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Message & { replyCount?: number };
    await expectMessageSchema(body);
    // The same object history serves, its cursor and advisory replyCount included.
    const history = (await (await app.request(path)).json()) as Page;
    expect(body).toEqual(history.items.find((m) => m.id === parent.message.id) as Message);
    expect(body.replyCount).toBe(1);
  });

  test("a hidden channel is 404 to a non-member and anonymously, 200 to a member (§11.3)", async () => {
    const { app, config, db } = freshApp("hidden");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, "private");
    const { message } = createMessage(db, config, {
      channelId: channel.id,
      groupId: group.id,
      author: alice.actor,
      type: "message",
      content: { text: "secret", mime: "text/plain" },
    });
    const path = `/api/groups/${group.id}/channels/${channel.id}/messages/${message.id}`;
    // The answer for a channel that does not exist, to compare against.
    const missing = await app.request(
      `/api/groups/${group.id}/channels/chn_nope/messages/${message.id}`,
    );
    expect(missing.status).toBe(404);
    const missingBody = (await missing.json()) as { errorCode: string };

    for (const res of [await app.request(path), await signedRequest(app, bob, "GET", path)]) {
      expect(res.status).toBe(404);
      expect(((await res.json()) as { errorCode: string }).errorCode).toBe(missingBody.errorCode);
    }

    seedMember(db, group.id, bob.actor, "member");
    expect((await signedRequest(app, bob, "GET", path)).status).toBe(200);
  });

  test("a message the channel does not hold is 404: unknown, or another channel's in the same group", async () => {
    const { app, config, db } = freshApp("elsewhere");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const here = await createChannel(app, alice, group.id, "public");
    const there = await createChannel(app, alice, group.id, "public");
    const { message } = createMessage(db, config, {
      channelId: there.id,
      groupId: group.id,
      author: alice.actor,
      type: "message",
      content: { text: "over there", mime: "text/plain" },
    });
    const path = `/api/groups/${group.id}/channels/${here.id}/messages`;

    expect((await app.request(`${path}/${message.id}`)).status).toBe(404);
    expect((await app.request(`${path}/msg_never`)).status).toBe(404);
    // Read through its own channel, it is there.
    const own = `/api/groups/${group.id}/channels/${there.id}/messages/${message.id}`;
    expect((await app.request(own)).status).toBe(200);
  });

  test("a tombstone is 200, as history lists it", async () => {
    const { app, config, db } = freshApp("tombstone");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, "public");
    const { message } = createMessage(db, config, {
      channelId: channel.id,
      groupId: group.id,
      author: alice.actor,
      type: "message",
      content: { text: "soon gone", mime: "text/plain" },
    });
    const path = `/api/groups/${group.id}/channels/${channel.id}/messages/${message.id}`;
    expect((await signedRequest(app, alice, "DELETE", path)).status).toBe(204);

    const res = await app.request(path);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Message;
    await expectMessageSchema(body);
    expect(body.deletedAt).toBeDefined();
    expect(body.id).toBe(message.id);
  });
});

// ---------------------------------------------------------------------------
// Direct messages
// ---------------------------------------------------------------------------

describe("GET /api/dms/{dmId}/messages/{messageId} (§7.4)", () => {
  let tmp: string;
  let fed: Federation;
  let alice: FedUser; // on a
  let bob: FedUser; // on b
  let carol: FedUser; // on b
  let dmId: string;
  /** alice's message to bob, held by b. */
  let msgId: string;
  /** carol's message to bob, held by b: another conversation's. */
  let otherId: string;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-single-dm-"));
    fed = startFederation(tmp);
    alice = await registerOn(fed.a, "alice");
    bob = await registerOn(fed.b, "bob");
    carol = await registerOn(fed.b, "carol");
    dmId = deriveDmId(alice.actor, bob.actor);
    const send = async (from: FedUser, id: string, text: string) => {
      const body = { clientMessageId: text, to: bob.actor, content: { mime: "text/plain", text } };
      const res = await signedTo(fed.b, from, "POST", `/api/federation/dms/${id}/messages`, body);
      expect(res.status).toBe(201);
      return ((await res.json()) as Message).id;
    };
    msgId = await send(alice, dmId, "hi bob");
    otherId = await send(carol, deriveDmId(carol.actor, bob.actor), "hi from carol");
  });
  afterAll(() => {
    fed.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  const path = (id: string) => `/api/dms/${dmId}/messages/${id}`;

  test("both participants read it as history lists it, reactions embedded", async () => {
    const react = await signedTo(fed.b, bob, "PUT", `${path(msgId)}/reactions/heart`);
    expect(react.status).toBe(201);
    for (const reader of [alice, bob]) {
      const res = await signedTo(fed.b, reader, "GET", path(msgId));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Message & { reactions?: unknown[] };
      await expectMessageSchema(body);
      expect(body.reactions?.length).toBe(1);
      const history = (await (
        await signedTo(fed.b, reader, "GET", `/api/dms/${dmId}/messages`)
      ).json()) as Page;
      expect(body).toEqual(history.items.find((m) => m.id === msgId) as Message);
    }
  });

  test("unsigned is 401: not an anonymous-reader route (§4.5)", async () => {
    const res = await fetch(`${fed.b.base}${path(msgId)}`);
    expect(res.status).toBe(401);
  });

  test("a non-participant gets the unknown-dmId 404", async () => {
    const res = await signedTo(fed.b, carol, "GET", path(msgId));
    expect(res.status).toBe(404);
    const unknown = await signedTo(fed.b, carol, "GET", `/api/dms/dm_${"0".repeat(64)}/messages`);
    expect(unknown.status).toBe(404);
  });

  test("a message this view does not hold is 404: unknown, or another conversation's", async () => {
    expect((await signedTo(fed.b, bob, "GET", path(otherId))).status).toBe(404);
    expect((await signedTo(fed.b, alice, "GET", path(otherId))).status).toBe(404);
    expect((await signedTo(fed.b, bob, "GET", path("msg_never"))).status).toBe(404);
  });

  test("a tombstone is 200", async () => {
    const del = await signedTo(
      fed.b,
      alice,
      "DELETE",
      `/api/federation/dms/${dmId}/messages/${msgId}`,
    );
    expect(del.status).toBe(204);
    const res = await signedTo(fed.b, bob, "GET", path(msgId));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Message;
    await expectMessageSchema(body);
    expect(body.deletedAt).toBeDefined();
  });
});
