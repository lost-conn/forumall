/**
 * §10.3 "Re-check before sending": what a push needs to still hold is checked
 * when an attempt starts and again once the push host is resolved, right before
 * the request is sent. Every case runs at both points, against the real guard
 * ({@link guardedPushFetch}) with an injected resolver and fetch, and the control
 * (nothing changed) is delivered. Plus: the payload is built from the message,
 * and encrypted to the keys, as they are at the attempt. The call pushes (ring,
 * ring-ended, missed call: §9.7) are re-checked like the rest, each with its
 * own conditions.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";

import type { Config } from "../src/config.ts";
import * as webPush from "../src/lib/web-push.ts";
import type { DirectCall } from "../src/provider/calls.ts";
import { storeDmMessage } from "../src/provider/dms.ts";
import { createMessage } from "../src/provider/messages.ts";
import { setPref } from "../src/provider/notification-prefs.ts";
import { createMissedCallNotification } from "../src/provider/notifications-feed.ts";
import { type PushDeps, guardedPushFetch, sendPushToRecipient } from "../src/provider/push-send.ts";
import type { PreviewMemo, PushSource } from "../src/provider/push-source.ts";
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
import { settledPushes } from "./helpers/settled-pushes.ts";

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
  /** alice ringing bob (a stand-in for the registry's call); a case may change it. */
  call: DirectCall;
  /** Whether the registry still holds {@link call}. */
  callHeld: boolean;
  /** The subscriptions the ring push was sent to (the ring-ended push's audience). */
  ringPushed: Set<string>;
  /** bob's `missedCall` entry for {@link call}. */
  missedCallId: string;
  /** The sender's view of the provider; a case may change it. */
  deps: {
    db: PushDeps["db"];
    config: Config;
    hub: PushDeps["hub"];
    calls: NonNullable<PushDeps["calls"]>;
  };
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
  const call: DirectCall = {
    kind: "direct",
    id: "call_ring",
    dmId,
    caller: alice.actor,
    callee: bob.actor,
    video: false,
    startedBy: alice.actor,
    startedAt: Date.now(),
    state: "ringing",
    activeAt: null,
    ringTimer: null,
    participants: [],
  };
  const missed = createMissedCallNotification(b.db, {
    recipient: "bob",
    callId: call.id,
    dmId,
    caller: alice.actor,
    video: false,
  });
  if (missed === null) throw new Error("no missedCall entry");
  const f: Fixture = {
    b,
    alice,
    bob,
    receiver,
    groupId,
    channelId,
    messageId: message.id,
    dmId,
    dmMessageId: dm.message.id,
    call,
    callHeld: true,
    ringPushed: new Set(listSubscriptions(b.db, "bob").map((sub) => sub.id)),
    missedCallId: missed.id,
    deps: {
      db: b.db,
      config: b.config,
      hub: { liveConnectionCount: () => 0, hasLiveKeyConnection: () => false },
      calls: { callById: (id) => (f.callHeld && id === call.id ? call : undefined) },
    },
  };
  return f;
}

async function subscribe(b: Booted, who: Signer, receiver: PushReceiver): Promise<void> {
  const res = await signedReq(b, who, "POST", "/api/push/subscribe", {
    endpoint: ENDPOINT,
    keys: receiver.keys,
  });
  expect(res.status).toBe(201);
}

type Entry = "mention" | "reply" | "message" | "dm" | "ring" | "callEnded" | "missedCall";

function sourceOf(f: Fixture, entry: Entry): PushSource {
  const { dmId, call } = f;
  switch (entry) {
    case "dm":
      return { kind: "dm", dmId, messageId: f.dmMessageId };
    case "ring":
      return { kind: "ring", callId: call.id, dmId };
    case "callEnded":
      return {
        kind: "callEnded",
        callId: call.id,
        dmId,
        reason: "missed",
        subscriptionIds: f.ringPushed,
      };
    case "missedCall":
      return {
        kind: "missedCall",
        callId: call.id,
        dmId,
        caller: call.caller,
        video: false,
        notificationId: f.missedCallId,
      };
    default:
      return { kind: "channel", type: entry, channelId: f.channelId, messageId: f.messageId };
  }
}

/** What the push service got, unchecked: the sender swallows whatever `fetch` throws. */
interface Sent {
  encoding: string | null;
  body: Uint8Array<ArrayBuffer>;
}

/** Attempt the push, running `duringDns` while its host is resolved. */
async function attempt(
  f: Fixture,
  entry: Entry,
  duringDns: () => unknown = () => {},
  memo: PreviewMemo = {},
) {
  const sent: Sent[] = [];
  let lookups = 0;
  const transport = guardedPushFetch({
    async resolve() {
      lookups += 1;
      await duringDns();
      return ["93.184.216.34"];
    },
    async fetch(request) {
      const record: Sent = {
        encoding: request.headers.get("content-encoding"),
        body: new Uint8Array(),
      };
      sent.push(record);
      record.body = new Uint8Array(await request.arrayBuffer());
      return new Response(null, { status: 201 });
    },
  });
  const accepted = await sendPushToRecipient(
    f.deps,
    f.bob.actor,
    sourceOf(f, entry),
    memo,
    transport,
  );
  for (const { encoding } of sent) expect(encoding).toBe("aes128gcm");
  return { accepted, bodies: sent.map(({ body }) => body), lookups };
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
const CALL: Entry[] = ["ring", "callEnded", "missedCall"];
const ALL: Entry[] = [...CHANNEL, "dm", ...CALL];
/** One entry of each kind, for what every push needs. */
const EACH: Entry[] = ["mention", "dm", ...CALL];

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
    entries: EACH,
    change: (f) =>
      run(f, "UPDATE users SET guest = 1, expires_at = ? WHERE handle = 'bob'", Date.now() - 1),
  },
  {
    name: "the account is gone",
    entries: EACH,
    change: (f) => run(f, "DELETE FROM users WHERE handle = 'bob'"),
  },
  {
    name: "the user has a live connection",
    // Not the ring-ended push: it goes to every device rung, connected or not.
    entries: ["mention", "dm", "ring", "missedCall"],
    change: (f) => {
      f.deps.hub = { liveConnectionCount: (actor) => (actor === f.bob.actor ? 1 : 0) };
    },
  },
  {
    name: "the federation policy denies the push host",
    entries: EACH,
    change: (f) => {
      f.deps.config = { ...f.b.config, federationDeny: [HOST] };
    },
  },
  {
    name: "the user unsubscribed",
    entries: EACH,
    change: (f) =>
      ok(signedReq(f.b, f.bob, "POST", "/api/push/unsubscribe", { endpoint: ENDPOINT })),
  },
  {
    name: "the subscription moved to another user",
    entries: EACH,
    change: (f) => subscribe(f.b, f.alice, f.receiver),
  },
  {
    name: "the subscription is another user's though its key is still the user's",
    entries: EACH,
    change: (f) => run(f, "UPDATE push_subscriptions SET recipient = 'alice'"),
  },
  {
    name: "the device key is revoked",
    entries: EACH,
    change: (f) => ok(signedReq(f.b, f.bob, "DELETE", `/api/auth/device-keys/${f.bob.keyId}`)),
  },
  {
    name: "the device key is marked revoked and the subscription still stored",
    entries: EACH,
    change: (f) => run(f, "UPDATE device_keys SET revoked = 1 WHERE key_id = ?", f.bob.keyId),
  },
  {
    name: "the call is answered (no longer ringing)",
    entries: ["ring"],
    change: (f) => {
      f.call.state = "active";
    },
  },
  {
    name: "the call is gone",
    entries: ["ring"],
    change: (f) => {
      f.callHeld = false;
    },
  },
  {
    name: "the subscription's device key has a live connection",
    entries: ["ring"],
    change: (f) => {
      f.deps.hub = {
        liveConnectionCount: () => 1,
        hasLiveKeyConnection: (actor, keyId) => actor === f.bob.actor && keyId === f.bob.keyId,
      };
    },
  },
  {
    name: "the subscription was not sent the ring push",
    entries: ["callEnded"],
    change: (f) => f.ringPushed.clear(),
  },
  {
    name: "the missedCall entry is gone",
    entries: ["missedCall"],
    change: (f) => run(f, "DELETE FROM notifications WHERE id = ?", f.missedCallId),
  },
  {
    name: "the device key is another user's",
    entries: EACH,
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

  test("call pushes: a live connection of another device leaves the ring push; none stops the ring-ended push", async () => {
    const f = await pushable();
    f.deps.hub = { liveConnectionCount: () => 1, hasLiveKeyConnection: () => false };
    expect(await attempt(f, "ring")).toMatchObject({ accepted: 1 });
    f.deps.hub = { liveConnectionCount: () => 1, hasLiveKeyConnection: () => true };
    expect(await attempt(f, "callEnded")).toMatchObject({ accepted: 1 });
  });

  test("a group or channel set to `none` does not affect a call push", async () => {
    const f = await pushable();
    setPref(f.b.db, "bob", "group", f.groupId, "none");
    for (const entry of CALL) expect(await attempt(f, entry)).toMatchObject({ accepted: 1 });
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
  const EDITED = { mime: "text/plain", text: "edited" };
  const pathOf = (f: Fixture, entry: "message" | "dm") =>
    entry === "dm"
      ? `/api/dms/${f.dmId}/messages/${f.dmMessageId}`
      : `/api/groups/${f.groupId}/channels/${f.channelId}/messages/${f.messageId}`;
  const edit = (f: Fixture, entry: "message" | "dm") =>
    ok(signedReq(f.b, f.alice, "PATCH", pathOf(f, entry), { content: EDITED }));
  const storeText = (f: Fixture, entry: "message" | "dm", text: string) =>
    run(
      f,
      `UPDATE ${entry === "dm" ? "dm_messages" : "messages"} SET content = ? WHERE id = ?`,
      JSON.stringify({ ...EDITED, text }),
      entry === "dm" ? f.dmMessageId : f.messageId,
    );

  /** Run `change` at the end of encrypting each payload, with how many came before. */
  async function whileEncrypting<T>(
    change: (done: number) => unknown,
    during: () => Promise<T>,
  ): Promise<T> {
    let done = 0;
    const real = webPush.buildPushRequest;
    const spy = spyOn(webPush, "buildPushRequest").mockImplementation(async (...args) => {
      const request = await real(...args);
      await change(done);
      done += 1;
      return request;
    });
    try {
      return await during();
    } finally {
      spy.mockRestore();
    }
  }

  for (const entry of ["message", "dm"] as const) {
    test(`${entry}: it previews the text as edited since`, async () => {
      const f = await pushable();
      await edit(f, entry);
      const { bodies } = await attempt(f, entry);
      expect(await f.receiver.decrypt(at(bodies, 0))).toMatchObject({ body: "edited" });
    });

    test(`${entry}: edited while the host is resolved, only the new text is sent`, async () => {
      const f = await pushable();
      // Another recipient's push of this message has already made its preview.
      const memo: PreviewMemo = {};
      await attempt(f, entry, () => {}, memo);
      expect(memo.last?.preview).toBe("hello");
      const { accepted, bodies } = await attempt(f, entry, () => edit(f, entry), memo);
      expect(accepted).toBe(1);
      expect(bodies).toHaveLength(1);
      expect(await f.receiver.decrypt(at(bodies, 0))).toMatchObject({ body: "edited" });
    });

    test(`${entry}: edited while the payload is encrypted, only the new text is sent`, async () => {
      const f = await pushable();
      const { bodies } = await whileEncrypting(
        (done) => done < 2 && storeText(f, entry, `edit ${done + 1}`),
        () => attempt(f, entry),
      );
      expect(bodies).toHaveLength(1);
      expect(await f.receiver.decrypt(at(bodies, 0))).toMatchObject({ body: "edit 2" });
    });

    test(`${entry}: deleted while the payload is encrypted, nothing is sent`, async () => {
      const f = await pushable();
      const result = await whileEncrypting(
        () => ok(signedReq(f.b, f.alice, "DELETE", pathOf(f, entry))),
        () => attempt(f, entry),
      );
      expect(result).toMatchObject({ accepted: 0, bodies: [] });
    });

    test(`${entry}: withdrawn once it was edited while the payload was encrypted`, async () => {
      const f = await pushable();
      const result = await whileEncrypting(
        (done) =>
          done === 0
            ? storeText(f, entry, "edited")
            : ok(signedReq(f.b, f.alice, "DELETE", pathOf(f, entry))),
        () => attempt(f, entry),
      );
      expect(result).toMatchObject({ accepted: 0, bodies: [] });
    });
  }

  for (const [edits, sent] of [
    [4, 1],
    [5, 0],
  ] as const) {
    test(`edited during each of ${edits} encryptions: ${sent} sent, 5 encryptions`, async () => {
      const f = await pushable();
      const errors = spyOn(console, "error").mockImplementation(() => {});
      let encryptions = 0;
      try {
        const { accepted, bodies, lookups } = await whileEncrypting(
          (done) => {
            encryptions += 1;
            if (done < edits) storeText(f, "dm", `edit ${done + 1}`);
            // Without a bound it would not end.
            if (done > 20) throw new Error("unbounded");
          },
          () => attempt(f, "dm"),
        );
        expect({ accepted, lookups, encryptions }).toEqual({
          accepted: sent,
          lookups: 1,
          encryptions: 5,
        });
        expect(bodies).toHaveLength(sent);
        for (const body of bodies) {
          expect(await f.receiver.decrypt(body)).toMatchObject({ body: "edit 4" });
        }
        // Given up on, and not silently.
        const said = errors.mock.calls.map(([line]) => String(line));
        expect(said.filter((line) => line.includes("changed during each of 5"))).toHaveLength(
          1 - sent,
        );
      } finally {
        errors.mockRestore();
      }
    });
  }

  for (const [when, attemptWith] of [
    ["the host is resolved", (f: Fixture, renew: () => unknown) => attempt(f, "dm", renew)],
    [
      "the payload is encrypted",
      (f: Fixture, renew: () => unknown) =>
        whileEncrypting(
          (done) => done === 0 && renew(),
          () => attempt(f, "dm"),
        ),
    ],
  ] as const) {
    test(`keys renewed while ${when}: it is encrypted to the new ones`, async () => {
      const f = await pushable();
      const renewed = createPushReceiver();
      const { bodies } = await attemptWith(f, () => subscribe(f.b, f.bob, renewed));
      expect(bodies).toHaveLength(1);
      expect(await renewed.decrypt(at(bodies, 0))).toMatchObject({ body: "hello" });
    });
  }

  test("a message the user has read is still pushed", async () => {
    const f = await pushable();
    await ok(
      signedReq(f.b, f.bob, "PATCH", "/api/me/read-markers", {
        markers: [{ scopeId: f.channelId, lastReadMessageId: f.messageId }],
      }),
    );
    expect(await attempt(f, "message")).toMatchObject({ accepted: 1 });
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
        const pushes = await settledPushes(() =>
          ok(
            signedReq(f.b, f.alice, "POST", `/api/federation/dms/${f.dmId}/messages`, {
              clientMessageId: `live-${sequence}`,
              content: { mime: "text/plain", text: "hi" },
            }),
          ),
        );
        expect(pushes).toHaveLength(1);
      } finally {
        globalThis.fetch = real;
      }
      return urls.length;
    };
    run(f, "UPDATE push_subscriptions SET endpoint = 'https://93.184.216.34/bob'");
    const ws = await connectAuthenticated(f.b, f.bob);
    expect(await pushedWhile()).toBe(0);
    // The server has seen the close once its hub drops the connection.
    const hub = f.b.app.__hub;
    ws.close();
    while (hub.liveConnectionCount(f.bob.actor) > 0) await Bun.sleep(1);
    expect(await pushedWhile()).toBe(1);
  });
});
