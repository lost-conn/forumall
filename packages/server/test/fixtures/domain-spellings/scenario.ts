/**
 * The life of a small provider, played against a server of some version through
 * its API (`generate.ts`), and what a server that upgraded its database must then
 * show each user. Not part of the suite.
 */
import { canonicalActor } from "@forumall/shared";

import { type Answer, type FixtureUser, type Server, text } from "./server.ts";

export type { FixtureUser } from "./server.ts";

/** What the upgraded server must show, by canonical actor. */
export interface Expected {
  /** Owner → author → how many direct messages the owner's inbox holds from them. */
  readonly inbox: Record<string, Record<string, number>>;
  /** Owner → the counterparties its conversation list must name. */
  readonly conversations: Record<string, string[]>;
  /** Group id → member → role. */
  readonly roles: Record<string, Record<string, string>>;
}

/** The second provider, and its user. */
export interface Remote {
  readonly server: Server;
  readonly rob: FixtureUser;
}

/** The canonical spelling of `actor`, by this tree's rules. */
function canonical(actor: string): string {
  const c = canonicalActor(actor);
  if (c === null) throw new Error(`not an actor: ${actor}`);
  return c;
}

class Record_ {
  readonly inbox: Record<string, Record<string, number>> = {};
  readonly conversations: Record<string, string[]> = {};
  readonly roles: Record<string, Record<string, string>> = {};

  /** `owner` names `peer` in its conversation list. */
  listed(owner: string, peer: string) {
    const list = this.conversations[canonical(owner)] ?? [];
    if (!list.includes(canonical(peer))) list.push(canonical(peer));
    this.conversations[canonical(owner)] = list;
  }
  received(owner: string, author: string) {
    const mine = this.inbox[canonical(owner)] ?? {};
    mine[canonical(author)] = (mine[canonical(author)] ?? 0) + 1;
    this.inbox[canonical(owner)] = mine;
    this.listed(owner, author);
  }
  role(groupId: string, actor: string, role: string) {
    this.roles[groupId] = { ...this.roles[groupId], [canonical(actor)]: role };
  }
}

const ok = (a: Answer) => a.status >= 200 && a.status < 300;

/** `user` as the server takes it: as spelled first, else in its canonical spelling. */
async function signer(s: Server, user: FixtureUser): Promise<FixtureUser> {
  if (ok(await s.request(user, "GET", "/api/me/dms"))) return user;
  return { ...user, actor: `${user.handle}@${s.authority}` };
}

const message = (text: string, mentions: readonly string[]) => ({
  type: "message",
  content: { text, mime: "text/plain" },
  clientMessageId: crypto.randomUUID(),
  mentions,
});

/** A channel message: over REST where that version has it, else over the WebSocket. */
async function channelMessage(
  s: Server,
  who: FixtureUser,
  where: { groupId: string; channelId: string },
  body: string,
  mentions: readonly string[],
): Promise<string | undefined> {
  const payload = message(body, mentions);
  const path = `/api/groups/${where.groupId}/channels/${where.channelId}/messages`;
  const r = await s.request(who, "POST", path, payload);
  if (ok(r)) return text(r.body, "id");
  if (r.status !== 404) return undefined;
  return s.wsMessage(who, { ...payload, ...where });
}

/**
 * A direct message from `from` to `to` (spelled as its sender names it), stored at
 * `at`, the recipient's provider. The id is derived as that version's client did
 * from the name it was given, and from the canonical one when that is refused.
 */
async function dm(
  at: Server,
  from: FixtureUser,
  to: string,
  body: string,
  mentions: readonly string[],
  record: Record_,
) {
  const payload = message(body, mentions);
  for (const recipient of [to, `${to.slice(0, to.lastIndexOf("@"))}@${at.authority}`]) {
    const id = at.shared.deriveDmId(from.actor, recipient);
    for (const path of [`/api/federation/dms/${id}/messages`, `/api/dms/${id}/messages`]) {
      const r = await at.request(from, "POST", path, payload);
      if (r.status === 404) continue;
      if (!ok(r)) break;
      record.received(to, from.actor);
      const m = r.body.message ?? r.body;
      return { id, recipient, message: m as Record<string, unknown> };
    }
  }
  return undefined;
}

/**
 * The provider's life. `round` tells the users of a second round from the first;
 * `prior` are the first round's users, who write to the second's.
 */
export async function scenario(
  s: Server,
  remote: Remote,
  round: string,
  prior: FixtureUser[] = [],
) {
  const record = new Record_();
  const raw = (u: FixtureUser) => `${u.handle}@${s.domain}`;
  const alice = await signer(s, await s.register(`alice${round}`, s.domain));
  const bob = await s.register(`bob${round}`, s.authority);
  const carol = await signer(s, await s.register(`carol${round}`, s.domain));
  const users = [alice, bob, carol];

  const g = await s.request(alice, "POST", "/api/groups", {
    name: "G",
    joinPolicy: "open",
    tier: "members",
  });
  const groupId = text(g.body, "id");
  record.role(groupId, alice.actor, "owner");
  const ch = await s.request(alice, "POST", `/api/groups/${groupId}/channels`, {
    ...{ name: "c", type: "text", tier: "members" },
  });
  const where = { groupId, channelId: text(ch.body, "id") };
  for (const who of [bob, carol]) {
    if (ok(await s.request(who, "POST", `/api/groups/${groupId}/join`, {})))
      record.role(groupId, who.actor, "member");
  }
  // Bob named as DOMAIN is written, else as he is stored.
  for (const name of [raw(bob), bob.actor]) {
    const path = `/api/groups/${groupId}/members/${encodeURIComponent(name)}`;
    if (ok(await s.request(alice, "PATCH", path, { role: "admin" }))) {
      record.role(groupId, bob.actor, "admin");
      break;
    }
  }
  const invite = await s.request(alice, "POST", `/api/groups/${groupId}/invites`, {
    ...{ role: "guest", grantsGuest: true },
  });
  const keys = s.shared.generateKeyPair();
  const made = await s.request(null, "POST", `/api/invites/${text(invite.body, "token")}/guest`, {
    ...{ public_key: keys.publicKey, algorithm: "Ed25519", device_name: "d" },
  });
  // A version that answered 500 stored the guest all the same, with no key to sign.
  let guest: FixtureUser | undefined;
  if (ok(made)) {
    const actor = text(made.body, "actor");
    const handle = actor.slice(0, actor.lastIndexOf("@"));
    guest = { handle, actor, keyId: text(made.body, "key_id"), privateKey: keys.privateKey };
    users.push(guest);
    record.role(groupId, actor, "guest");
  }
  const members = [bob, carol, ...(guest ? [guest] : [])];

  // The channel: mentions spelled as DOMAIN is written, and reactions.
  const m1 = await channelMessage(s, alice, where, `hi @${raw(bob)}`, [raw(bob)]);
  await channelMessage(s, carol, where, `and @${raw(alice)}`, [raw(alice), bob.actor]);
  if (guest) await channelMessage(s, guest, where, `a guest to @${raw(carol)}`, [raw(carol)]);
  for (const who of members) {
    const path = `/api/groups/${groupId}/channels/${where.channelId}/messages/${m1}/reactions/%F0%9F%91%8D`;
    await s.request(who, "PUT", path);
  }

  // Direct messages both ways, a guest's, and a user's of the other provider.
  const ab = await dm(s, alice, raw(bob), `hello @${raw(bob)}`, [raw(bob)], record);
  await dm(s, alice, bob.actor, "again", [], record);
  const ba = await dm(s, bob, raw(alice), `yo @${raw(alice)}`, [raw(alice)], record);
  await dm(s, carol, raw(alice), "from carol", [], record);
  await dm(s, alice, raw(carol), "to carol", [raw(alice)], record);
  if (guest) {
    await dm(s, guest, raw(alice), "guest here", [], record);
    await dm(s, alice, guest.actor, `hello @${guest.actor}`, [guest.actor], record);
  }
  const ra = await dm(s, remote.rob, raw(alice), `from afar @${raw(alice)}`, [raw(alice)], record);
  for (const p of prior) {
    await dm(s, p, raw(bob), `from round one, @${raw(bob)}`, [raw(bob)], record);
    await dm(s, bob, p.actor, "to round one", [], record);
  }

  // Reactions to direct messages, a pointer with its preview, read markers.
  for (const [thread, who] of [
    [ba, alice],
    [ra, alice],
  ] as const) {
    const id = thread?.message.id;
    if (thread && typeof id === "string")
      await s.request(who, "PUT", `/api/dms/${thread.id}/messages/${id}/reactions/%E2%9D%A4`);
  }
  if (ab) {
    // Bob named as the id was made, else in lower case, which some versions asked for.
    for (const name of [ab.recipient, ab.recipient.toLowerCase()]) {
      const put = await s.request(alice, "PUT", `/api/me/dms/${ab.id}`, {
        ...{ with: name, lastMessage: ab.message },
      });
      if (ok(put)) {
        record.listed(alice.actor, name);
        break;
      }
    }
    // What Alice wrote to Rob is at his provider; hers is the pointer and its preview,
    // a message as her provider answers one.
    const toRob = s.shared.deriveDmId(alice.actor, remote.rob.actor);
    const preview = {
      ...ab.message,
      id: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
      content: { text: `to @${remote.rob.actor} and @${raw(bob)}`, mime: "text/plain" },
      mentions: [remote.rob.actor, raw(bob)],
      clientMessageId: crypto.randomUUID(),
    };
    const put = await s.request(alice, "PUT", `/api/me/dms/${toRob}`, {
      ...{ with: remote.rob.actor, lastMessage: preview },
    });
    if (ok(put)) record.listed(alice.actor, remote.rob.actor);
  }
  const markers = [
    [bob, ba],
    [alice, ra],
  ] as const;
  for (const [who, thread] of markers) {
    if (thread && typeof thread.message.id === "string") {
      await s.request(who, "PATCH", "/api/me/read-markers", {
        markers: [{ scopeId: thread.id, lastReadMessageId: thread.message.id }],
      });
    }
  }

  // Contacts and privacy lists, naming users as DOMAIN is written.
  await s.request(alice, "POST", "/api/me/contacts", { user: raw(bob) });
  await s.request(carol, "POST", "/api/me/contacts", { user: raw(alice) });
  for (const path of ["/api/me/privacy", "/api/users/me/privacy"]) {
    const current = await s.request(bob, "GET", path);
    if (!ok(current)) continue;
    await s.request(bob, "PUT", path, {
      ...current.body,
      ...{ denyList: [raw(carol)], allowList: [raw(alice), remote.rob.actor] },
    });
    break;
  }

  const expected: Expected = {
    inbox: record.inbox,
    conversations: record.conversations,
    roles: record.roles,
  };
  return { users, expected };
}
