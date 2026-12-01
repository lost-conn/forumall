/**
 * §10.3 "Re-check before sending": what a push needs to still hold is checked
 * when an attempt starts and again once the push host is resolved, right before
 * the request is sent. Every case runs at both points, against the real guard
 * ({@link guardedPushFetch}) with an injected resolver and fetch, and the control
 * (nothing changed) is delivered. Plus: the payload is built from the message,
 * and encrypted to the keys, as they are at the attempt.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";

import type { Config } from "../src/config.ts";
import { storeDmMessage } from "../src/provider/dms.ts";
import { createMessage } from "../src/provider/messages.ts";
import { setPref } from "../src/provider/notification-prefs.ts";
import { type PushDeps, guardedPushFetch, sendPushToRecipient } from "../src/provider/push-send.ts";
import type { PushSource } from "../src/provider/push-source.ts";
import { listSubscriptions } from "../src/provider/push.ts";
import { at } from "./helpers/at.ts";
import {
  type Booted,
  type Signer,
  addMember,
  boot,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";
import { type PushReceiver, createPushReceiver } from "./helpers/push-receiver.ts";

const HOST = "push.example.net";
const ENDPOINT = `https://${HOST}/bob`;

let tmp: string;
let sequence = 0;
const booted: Booted[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-push-recheck-"));
});
afterAll(() => {
  for (const b of booted) b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

interface Fixture {
  b: Booted;
  alice: Signer;
  bob: Signer;
  receiver: PushReceiver;
  groupId: string;
  channelId: string;
  messageId: string;
  dmId: string;
  dmMessageId: string;
  /** The sender's view of the provider; a case may change it. */
  deps: { db: PushDeps["db"]; config: Config; hub: PushDeps["hub"] };
}

/** alice wrote in a members-only channel bob reads, and sent him a DM; he has one browser. */
async function fixture(): Promise<Fixture> {
  sequence += 1;
  const b = boot(tmp, `recheck-${sequence}`);
  booted.push(b);
  const alice = await registerUserWithKey(b, "alice");
  const bob = await registerUserWithKey(b, "bob");
  const { groupId, channelId } = await makeGroupChannel(b, alice, "group");
  addMember(b, groupId, bob, "member");
  const receiver = createPushReceiver();
  await subscribe(b, bob, receiver);
  const content = { mime: "text/plain", text: "hello" };
  const { message } = createMessage(b.db, b.config, {
    channelId,
    groupId,
    author: alice.actor,
    type: "message",
    content,
  });
  const dmId = deriveDmId(alice.actor, bob.actor);
  const dm = storeDmMessage(b.db, b.config, {
    owner: "bob",
    dmId,
    author: alice.actor,
    content,
    attachments: [],
    clientMessageId: "dm-1",
  });
  return {
    b,
    alice,
    bob,
    receiver,
    groupId,
    channelId,
    messageId: message.id,
    dmId,
    dmMessageId: dm.message.id,
    deps: { db: b.db, config: b.config, hub: { liveConnectionCount: () => 0 } },
  };
}

async function subscribe(b: Booted, who: Signer, receiver: PushReceiver): Promise<void> {
  const res = await signedReq(b, who, "POST", "/api/push/subscribe", {
    endpoint: ENDPOINT,
    keys: receiver.keys,
  });
  expect(res.status).toBe(201);
}

type Entry = "mention" | "reply" | "message" | "dm";

function sourceOf(f: Fixture, entry: Entry): PushSource {
  return entry === "dm"
    ? { kind: "dm", dmId: f.dmId, messageId: f.dmMessageId }
    : { kind: "channel", type: entry, channelId: f.channelId, messageId: f.messageId };
}

/** Attempt the push, running `duringDns` while its host is resolved. */
async function attempt(f: Fixture, entry: Entry, duringDns: () => unknown = () => {}) {
  const bodies: Uint8Array<ArrayBuffer>[] = [];
  let lookups = 0;
  const transport = guardedPushFetch({
    async resolve() {
      lookups += 1;
      await duringDns();
      return ["93.184.216.34"];
    },
    async fetch(request) {
      bodies.push(new Uint8Array(await request.arrayBuffer()));
      return new Response(null, { status: 201 });
    },
  });
  const accepted = await sendPushToRecipient(
    f.deps,
    f.bob.actor,
    sourceOf(f, entry),
    {},
    transport,
  );
  return { accepted, bodies, lookups };
}

const run = (f: Fixture, sql: string, ...args: (string | number)[]) =>
  expect(f.b.db.sqlite.prepare(sql).run(...args).changes).toBeGreaterThan(0);

async function ok(res: Promise<Response>): Promise<void> {
  expect((await res).status).toBeLessThan(300);
}

interface Case {
  name: string;
  entries: Entry[];
  change: (f: Fixture) => unknown;
}

const CHANNEL: Entry[] = ["mention", "reply", "message"];
const ALL: Entry[] = [...CHANNEL, "dm"];

const CASES: Case[] = [
  {
    name: "the message is deleted",
    entries: ["mention"],
    change: (f) =>
      ok(
        signedReq(
          f.b,
          f.alice,
          "DELETE",
          `/api/groups/${f.groupId}/channels/${f.channelId}/messages/${f.messageId}`,
        ),
      ),
  },
  {
    name: "the message is gone",
    entries: ["mention"],
    change: (f) => run(f, "DELETE FROM messages WHERE id = ?", f.messageId),
  },
  {
    name: "the user left the group",
    entries: ["mention"],
    change: (f) => run(f, "DELETE FROM group_members WHERE user = ?", f.bob.actor),
  },
  {
    name: "a channel `view` list stops including the user",
    entries: ["message"],
    change: (f) =>
      run(f, `UPDATE channels SET permissions = '{"view":["admin"]}' WHERE id = ?`, f.channelId),
  },
  {
    name: "the channel is gone",
    entries: ["mention"],
    change: (f) => run(f, "DELETE FROM channels WHERE id = ?", f.channelId),
  },
  {
    name: "the channel is set to `none`",
    entries: CHANNEL,
    change: (f) => setPref(f.b.db, "bob", "channel", f.channelId, "none"),
  },
  {
    name: "the channel is set back to `mentions`",
    entries: ["message"],
    change: (f) => setPref(f.b.db, "bob", "channel", f.channelId, "mentions"),
  },
  {
    name: "the DM copy is deleted",
    entries: ["dm"],
    change: (f) =>
      ok(signedReq(f.b, f.alice, "DELETE", `/api/dms/${f.dmId}/messages/${f.dmMessageId}`)),
  },
  {
    name: "the DM copy is gone",
    entries: ["dm"],
    change: (f) => run(f, "DELETE FROM dm_messages WHERE id = ?", f.dmMessageId),
  },
  {
    name: "the account is a guest past its `expiresAt`",
    entries: ["mention", "dm"],
    change: (f) =>
      run(f, "UPDATE users SET guest = 1, expires_at = ? WHERE handle = 'bob'", Date.now() - 1),
  },
  {
    name: "the account is gone",
    entries: ["mention", "dm"],
    change: (f) => run(f, "DELETE FROM users WHERE handle = 'bob'"),
  },
  {
    name: "the user has a live connection",
    entries: ["mention", "dm"],
    change: (f) => {
      f.deps.hub = { liveConnectionCount: (actor) => (actor === f.bob.actor ? 1 : 0) };
    },
  },
  {
    name: "the federation policy denies the push host",
    entries: ["mention", "dm"],
    change: (f) => {
      f.deps.config = { ...f.b.config, federationDeny: [HOST] };
    },
  },
  {
    name: "the user unsubscribed",
    entries: ["mention", "dm"],
    change: (f) =>
      ok(signedReq(f.b, f.bob, "POST", "/api/push/unsubscribe", { endpoint: ENDPOINT })),
  },
  {
    name: "the subscription moved to another user",
    entries: ["mention", "dm"],
    change: (f) => subscribe(f.b, f.alice, f.receiver),
  },
  {
    name: "the subscription is another user's though its key is still the user's",
    entries: ["mention", "dm"],
    change: (f) => run(f, "UPDATE push_subscriptions SET recipient = 'alice'"),
  },
  {
    name: "the device key is revoked",
    entries: ["mention", "dm"],
    change: (f) => ok(signedReq(f.b, f.bob, "DELETE", `/api/auth/device-keys/${f.bob.keyId}`)),
  },
  {
    name: "the device key is marked revoked and the subscription still stored",
    entries: ["mention", "dm"],
    change: (f) => run(f, "UPDATE device_keys SET revoked = 1 WHERE key_id = ?", f.bob.keyId),
  },
  {
    name: "the device key is another user's",
    entries: ["mention", "dm"],
    change: (f) =>
      run(f, "UPDATE device_keys SET user_handle = 'alice' WHERE key_id = ?", f.bob.keyId),
  },
];

/** The fixture with the mode `message` entries need, so only the case's change matters. */
async function pushable(): Promise<Fixture> {
  const f = await fixture();
  setPref(f.b.db, "bob", "group", f.groupId, "all");
  return f;
}

describe("a push is sent only while everything it needs still holds (§10.3)", () => {
  for (const entry of ALL) {
    test(`control: an unchanged ${entry} is delivered`, async () => {
      const f = await pushable();
      expect(await attempt(f, entry)).toMatchObject({ accepted: 1, lookups: 1 });
    });
  }

  for (const { name, entries, change } of CASES) {
    for (const entry of entries) {
      test(`${entry}: ${name}, before the attempt`, async () => {
        const f = await pushable();
        await change(f);
        // Not even the host is looked up.
        expect(await attempt(f, entry)).toEqual({ accepted: 0, bodies: [], lookups: 0 });
      });

      test(`${entry}: ${name}, while the push is being prepared`, async () => {
        const f = await pushable();
        const { accepted, bodies, lookups } = await attempt(f, entry, () => change(f));
        expect({ accepted, bodies, lookups }).toEqual({ accepted: 0, bodies: [], lookups: 1 });
      });
    }
  }

  test("a payload encrypted to keys replaced meanwhile is not sent", async () => {
    const f = await pushable();
    const result = await attempt(f, "dm", () => subscribe(f.b, f.bob, createPushReceiver()));
    expect(result).toMatchObject({ accepted: 0, bodies: [], lookups: 1 });
  });

  test("a setting of a group or channel does not affect a DM", async () => {
    const f = await pushable();
    setPref(f.b.db, "bob", "group", f.groupId, "none");
    expect(await attempt(f, "dm")).toMatchObject({ accepted: 1 });
  });

  test("a guest whose `expiresAt` has not passed is pushed to", async () => {
    const f = await pushable();
    run(f, "UPDATE users SET guest = 1, expires_at = ? WHERE handle = 'bob'", Date.now() + 60_000);
    expect(await attempt(f, "dm")).toMatchObject({ accepted: 1 });
  });

  test("mentions and replies need only `mentions`, the default", async () => {
    const f = await fixture();
    expect(await attempt(f, "mention")).toMatchObject({ accepted: 1 });
    expect(await attempt(f, "reply")).toMatchObject({ accepted: 1 });
    expect(await attempt(f, "message")).toMatchObject({ accepted: 0 });
  });

  test("one of the user's browsers becoming unusable leaves the others", async () => {
    const f = await pushable();
    const other = { ...f.bob };
    expect(
      (
        await signedReq(f.b, other, "POST", "/api/push/subscribe", {
          endpoint: `${ENDPOINT}-2`,
          keys: createPushReceiver().keys,
        })
      ).status,
    ).toBe(201);
    expect(listSubscriptions(f.b.db, "bob")).toHaveLength(2);
    run(f, "UPDATE push_subscriptions SET device_key_id = 'dk_gone' WHERE endpoint = ?", ENDPOINT);
    expect(await attempt(f, "dm")).toMatchObject({ accepted: 1, lookups: 1 });
  });
});

describe("the payload is built at the attempt (§10.3)", () => {
  test("it previews the text as edited since, for a channel message and a DM", async () => {
    const f = await pushable();
    const edit = { content: { mime: "text/plain", text: "edited" } };
    await ok(
      signedReq(
        f.b,
        f.alice,
        "PATCH",
        `/api/groups/${f.groupId}/channels/${f.channelId}/messages/${f.messageId}`,
        edit,
      ),
    );
    await ok(
      signedReq(f.b, f.alice, "PATCH", `/api/dms/${f.dmId}/messages/${f.dmMessageId}`, edit),
    );
    for (const entry of ["message", "dm"] as const) {
      const { bodies } = await attempt(f, entry);
      expect(await f.receiver.decrypt(at(bodies, 0))).toMatchObject({ body: "edited" });
    }
  });

  test("it is encrypted to the keys of the latest subscribe", async () => {
    const f = await pushable();
    const renewed = createPushReceiver();
    await subscribe(f.b, f.bob, renewed);
    const { bodies } = await attempt(f, "message");
    expect(await renewed.decrypt(at(bodies, 0))).toMatchObject({ body: "hello" });
  });
});

describe("the live-connection check is the provider's real hub", () => {
  test("a connected user gets no push, and gets one once disconnected", async () => {
    const f = await pushable();
    const pushedWhile = async () => {
      const urls: string[] = [];
      const real = globalThis.fetch;
      const recording = async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const request = new Request(...args);
        if (new URL(request.url).hostname === "93.184.216.34") {
          urls.push(request.url);
          return new Response(null, { status: 201 });
        }
        return real(...args);
      };
      globalThis.fetch = Object.assign(recording, { preconnect: real.preconnect });
      try {
        sequence += 1;
        await ok(
          signedReq(f.b, f.alice, "POST", `/api/federation/dms/${f.dmId}/messages`, {
            clientMessageId: `live-${sequence}`,
            content: { mime: "text/plain", text: "hi" },
          }),
        );
        const deadline = Date.now() + (urls.length === 0 ? 300 : 0);
        while (urls.length === 0 && Date.now() < deadline) await Bun.sleep(5);
      } finally {
        globalThis.fetch = real;
      }
      return urls.length;
    };
    run(f, "UPDATE push_subscriptions SET endpoint = 'https://93.184.216.34/bob'");
    const ws = await connectAuthenticated(f.b, f.bob);
    expect(await pushedWhile()).toBe(0);
    const closed = Date.now() + 3000;
    ws.close();
    let pushed = 0;
    while (pushed === 0 && Date.now() < closed) pushed = await pushedWhile();
    expect(pushed).toBe(1);
  });
});
