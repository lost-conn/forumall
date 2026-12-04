/**
 * Every route that names a message under a channel's path answers only for a
 * message that channel holds (OFSCP §11.3: a hidden resource answers exactly as
 * a missing one). A message of another channel — one the caller can read, one
 * it cannot, or one in another group — put under a readable channel's path is
 * the missing-message `404`, and nothing about it (its reactions, its body) is
 * served or changed. The routes: the single-message read, the reactions
 * listing, edit, delete, reaction add and remove. The reply listing is scoped
 * to the channel instead (its parent need not exist, §7.2): it lists none of
 * the other channel's replies.
 *
 * Each foreign message is also checked through its own channel's path, so a
 * `404` here is the scope check and not some other refusal.
 */
import { describe, expect, test } from "bun:test";
import type { Channel, Message, Reaction } from "@forumall/shared";

import { createMessage, getMessageRow } from "../src/provider/messages.ts";
import { addReaction, listReactions } from "../src/provider/reactions.ts";
import {
  type App,
  type MembershipApp,
  type Signer,
  createGroup,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("message-channel-scope");

async function createChannel(app: App, owner: Signer, groupId: string, tier: string) {
  const res = await signedRequest(app, owner, "POST", `/api/groups/${groupId}/channels`, {
    type: "text",
    tier,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Channel;
}

/** A message `author` posted in `channel`, with one reply and `reactor`'s 👍. */
function seedMessage(
  { db, config }: Pick<MembershipApp, "db" | "config">,
  channel: Channel,
  author: string,
  reactor: string,
  text: string,
) {
  const base = { channelId: channel.id, groupId: channel.groupId, author };
  const content = { text, mime: "text/plain" };
  const { message } = createMessage(db, config, { ...base, type: "message", content });
  createMessage(db, config, {
    ...base,
    type: "message",
    content: { text: `${text} (reply)`, mime: "text/plain" },
    reference: { type: "reply", id: message.id },
  });
  addReaction(db, {
    messageId: message.id,
    channelId: channel.id,
    groupId: channel.groupId,
    author: reactor,
    key: "thumbsup",
    unicode: "👍",
  });
  return message;
}

/**
 * The world every test runs in. `alice` owns group G (channels `here`, `there`)
 * and group H (private channel `away`). `bob` is a member of G only. Bob wrote
 * a message in `there` (readable by him) and, while he was a member, one in
 * `away` (unreadable by him now); alice reacted to both. Alice also wrote one
 * in `away`, which she can read.
 */
async function world(name: string) {
  const env = freshApp(name);
  const { app, db } = env;
  const alice = await registerUserWithKey(app, "alice");
  const bob = await registerUserWithKey(app, "bob");
  const g = await createGroup(app, alice, { name: "G", tier: "public" });
  const h = await createGroup(app, alice, { name: "H", tier: "private" });
  seedMember(db, g.id, bob.actor, "member");
  const here = await createChannel(app, alice, g.id, "public");
  const there = await createChannel(app, alice, g.id, "public");
  const away = await createChannel(app, alice, h.id, "private");

  const bobsReadable = seedMessage(env, there, bob.actor, alice.actor, "bob in there");
  const bobsUnreadable = seedMessage(env, away, bob.actor, alice.actor, "bob in away");
  const alicesAway = seedMessage(env, away, alice.actor, alice.actor, "alice in away");
  const own = seedMessage(env, here, bob.actor, alice.actor, "bob in here");

  const herePath = `/api/groups/${g.id}/channels/${here.id}/messages`;
  return {
    ...env,
    alice,
    bob,
    here,
    there,
    away,
    own,
    herePath,
    /** Every foreign message, with its own channel and a caller that can read it there. */
    foreign: [
      { label: "bob's, in a channel bob can read", message: bobsReadable, channel: there },
      { label: "bob's, in a channel bob cannot read", message: bobsUnreadable, channel: away },
      { label: "alice's, in another group", message: alicesAway, channel: away },
    ],
  };
}

type World = Awaited<ReturnType<typeof world>>;

function ownPath(channel: Channel, messageId: string): string {
  return `/api/groups/${channel.groupId}/channels/${channel.id}/messages/${messageId}`;
}

/** The answer is the missing-message 404, and its body names nothing of `message`. */
async function expectNotFound(res: Response, message: Message): Promise<void> {
  expect(res.status).toBe(404);
  const text = await res.text();
  expect((JSON.parse(text) as { errorCode: string }).errorCode).toBe("not_found");
  expect(text).not.toContain(message.content.text);
  expect(text).not.toContain("thumbsup");
  expect(text).not.toContain("👍");
}

/** Who asks about each foreign message: its author, and alice (who reacted to it). */
function callers(w: World, message: Message): Signer[] {
  return message.author === w.bob.actor ? [w.bob, w.alice] : [w.alice];
}

describe("a message of another channel under a readable channel's path (§11.3)", () => {
  test("GET …/messages/{messageId} → 404, signed and anonymously", async () => {
    const w = await world("get");
    for (const { message, channel } of w.foreign) {
      const path = `${w.herePath}/${message.id}`;
      await expectNotFound(await w.app.request(path), message);
      for (const who of callers(w, message)) {
        await expectNotFound(await signedRequest(w.app, who, "GET", path), message);
      }
      expect(
        (await signedRequest(w.app, w.alice, "GET", ownPath(channel, message.id))).status,
      ).toBe(200);
    }
    expect((await w.app.request(`${w.herePath}/${w.own.id}`)).status).toBe(200);
  });

  test("GET …/messages/{messageId}/reactions → 404, listing none of its reactions", async () => {
    const w = await world("reactions-list");
    for (const { message, channel } of w.foreign) {
      const path = `${w.herePath}/${message.id}/reactions`;
      await expectNotFound(await w.app.request(path), message);
      for (const who of callers(w, message)) {
        await expectNotFound(await signedRequest(w.app, who, "GET", path), message);
      }
      // Through its own channel, its reaction is listed.
      const res = await signedRequest(
        w.app,
        w.alice,
        "GET",
        `${ownPath(channel, message.id)}/reactions`,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { items: Reaction[] }).items.map((r) => r.key)).toEqual([
        "thumbsup",
      ]);
    }
    // A message this channel holds: its reactions, as before.
    const res = await w.app.request(`${w.herePath}/${w.own.id}/reactions`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: Reaction[] }).items).toHaveLength(1);
    // A message nobody holds is the same 404 (it was an empty page before).
    expect((await w.app.request(`${w.herePath}/msg_never/reactions`)).status).toBe(404);
  });

  test("PATCH …/messages/{messageId} by its author → 404, the message unchanged", async () => {
    const w = await world("edit");
    for (const { message, channel } of w.foreign) {
      const author = message.author === w.bob.actor ? w.bob : w.alice;
      const res = await signedRequest(w.app, author, "PATCH", `${w.herePath}/${message.id}`, {
        content: { text: "rewritten", mime: "text/plain" },
      });
      await expectNotFound(res, message);
      expect(getMessageRow(w.db, channel.id, message.id)?.editedAt).toBeNull();
    }
    const res = await signedRequest(w.app, w.bob, "PATCH", `${w.herePath}/${w.own.id}`, {
      content: { text: "rewritten", mime: "text/plain" },
    });
    expect(res.status).toBe(200);
  });

  test("DELETE …/messages/{messageId} by its author or the owner → 404, not deleted", async () => {
    const w = await world("delete");
    for (const { message, channel } of w.foreign) {
      for (const who of callers(w, message)) {
        await expectNotFound(
          await signedRequest(w.app, who, "DELETE", `${w.herePath}/${message.id}`),
          message,
        );
      }
      expect(getMessageRow(w.db, channel.id, message.id)?.deletedAt).toBeNull();
    }
    expect((await signedRequest(w.app, w.bob, "DELETE", `${w.herePath}/${w.own.id}`)).status).toBe(
      204,
    );
  });

  test("PUT …/reactions/{key} → 404, adding nothing", async () => {
    const w = await world("reaction-add");
    for (const { message, channel } of w.foreign) {
      for (const who of callers(w, message)) {
        await expectNotFound(
          await signedRequest(w.app, who, "PUT", `${w.herePath}/${message.id}/reactions/heart`),
          message,
        );
      }
      const keys = listReactions(w.db, channel.id, message.id, {}).items.map((r) => r.key);
      expect(keys).toEqual(["thumbsup"]);
    }
    const res = await signedRequest(
      w.app,
      w.bob,
      "PUT",
      `${w.herePath}/${w.own.id}/reactions/heart`,
    );
    expect(res.status).toBe(201);
  });

  test("DELETE …/reactions/{key} by the reactor → 404, removing nothing", async () => {
    const w = await world("reaction-remove");
    for (const { message, channel } of w.foreign) {
      await expectNotFound(
        await signedRequest(
          w.app,
          w.alice,
          "DELETE",
          `${w.herePath}/${message.id}/reactions/thumbsup`,
        ),
        message,
      );
      expect(listReactions(w.db, channel.id, message.id, {}).items).toHaveLength(1);
    }
    const path = `${w.herePath}/${w.own.id}/reactions/thumbsup`;
    expect((await signedRequest(w.app, w.alice, "DELETE", path)).status).toBe(204);
    expect(listReactions(w.db, w.here.id, w.own.id, {}).items).toHaveLength(0);
  });

  test("GET …/messages/{messageId}/replies lists none of the other channel's replies", async () => {
    const w = await world("replies");
    for (const { message, channel } of w.foreign) {
      for (const res of [
        await w.app.request(`${w.herePath}/${message.id}/replies`),
        await signedRequest(w.app, w.alice, "GET", `${w.herePath}/${message.id}/replies`),
      ]) {
        expect(res.status).toBe(200);
        expect(((await res.json()) as { items: Message[] }).items).toEqual([]);
      }
      const res = await signedRequest(
        w.app,
        w.alice,
        "GET",
        `${ownPath(channel, message.id)}/replies`,
      );
      expect(((await res.json()) as { items: Message[] }).items).toHaveLength(1);
    }
    const res = await w.app.request(`${w.herePath}/${w.own.id}/replies`);
    expect(((await res.json()) as { items: Message[] }).items).toHaveLength(1);
  });
});

describe("listReactions (provider)", () => {
  test("lists a message's reactions only under the channel that holds it", async () => {
    const w = await world("provider-filter");
    for (const { message, channel } of w.foreign) {
      expect(listReactions(w.db, w.here.id, message.id, {}).items).toEqual([]);
      expect(listReactions(w.db, channel.id, message.id, {}).items).toHaveLength(1);
    }
  });
});
