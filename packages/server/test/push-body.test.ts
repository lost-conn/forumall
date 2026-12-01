/**
 * A push payload's `title` and `body` (§10.3), whichever route sends it (a channel
 * mention, reply or message, or a DM): the body is at most 120 Unicode code points,
 * without HTML markup, and the title gives a remote author as the full actor. Each push is produced by
 * the real route and decrypted with the subscription's keys, so what is
 * asserted is what a browser would get.
 *
 * The only thing replaced is the global `fetch` for the push host (an IP
 * literal, so the egress guard needs no DNS).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentSchema, MessageSchema, PushPayloadSchema, deriveDmId } from "@forumall/shared";

import { storeDmMessage } from "../src/provider/dms.ts";
import { fireMessageNotifications } from "../src/provider/message-notifications.ts";
import { createMessage } from "../src/provider/messages.ts";
import { setPref } from "../src/provider/notification-prefs.ts";
import { sendPushToRecipient } from "../src/provider/push-send.ts";
import type { PreviewMemo, PushSource } from "../src/provider/push-source.ts";
import { addSubscription, listSubscriptions } from "../src/provider/push.ts";
import { withRecordingGlobalFetch } from "./helpers/global-fetch-recorder.ts";
import {
  type Booted,
  type Signer,
  addMember,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";
import { offlineDeps, storeDmSource } from "./helpers/push-fixture.ts";
import { type PushReceiver, createPushReceiver } from "./helpers/push-receiver.ts";

const PUSH_ORIGIN = "https://93.184.216.34";

let tmp: string;
let b: Booted;
let alice: Signer;
let bob: Signer;
let ids: { groupId: string; channelId: string };
let receiver: PushReceiver;
let sequence = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-push-body-"));
  b = boot(tmp, "push-body");
  alice = await registerUserWithKey(b, "alice");
  bob = await registerUserWithKey(b, "bob");
  ids = await makeGroupChannel(b, alice, "group");
  addMember(b, ids.groupId, bob, "member");
  receiver = createPushReceiver();
  // Bob is notified of every message, so a plain one pushes too.
  setPref(b.db, "bob", "group", ids.groupId, "all");
  addSubscription(
    b.db,
    { handle: "bob", keyId: bob.keyId },
    { endpoint: `${PUSH_ORIGIN}/bob`, keys: receiver.keys },
  );
});
afterAll(() => {
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

const messagesPath = () => `/api/groups/${ids.groupId}/channels/${ids.channelId}/messages`;
const dmPath = () => `/api/federation/dms/${deriveDmId(alice.actor, bob.actor)}/messages`;

/** `who` creates a message of `text` at `path`. */
async function create(who: Signer, path: string, text: string, fields: object = {}) {
  sequence += 1;
  const res = await signedReq(b, who, "POST", path, {
    clientMessageId: `c-${sequence}`,
    content: { mime: "text/plain", text },
    ...fields,
  });
  expect(res.status).toBe(201);
  return MessageSchema.parse(await res.json());
}

/** The payload of the push that `send` (a request of alice's) makes to bob. */
async function pushedBy(send: () => Promise<unknown>): Promise<unknown> {
  const realFetch = globalThis.fetch;
  const pushed: Uint8Array<ArrayBuffer>[] = [];
  await withRecordingGlobalFetch(
    async (request) => {
      if (new URL(request.url).origin !== PUSH_ORIGIN) return realFetch(request);
      pushed.push(new Uint8Array(await request.arrayBuffer()));
      return new Response(null, { status: 201 });
    },
    async () => {
      await send();
      // Delivery is fire-and-forget: wait for it, bounded.
      const deadline = Date.now() + 3000;
      while (pushed.length === 0 && Date.now() < deadline) await Bun.sleep(5);
    },
  );
  const [message, ...more] = pushed;
  if (!message || more.length > 0) throw new Error(`expected one push, got ${pushed.length}`);
  return receiver.decrypt(message);
}

/** Every route that pushes a message text to bob, with the pushed `data.type`. */
const SENDERS: {
  type: "mention" | "reply" | "message" | "dm";
  send: (text: string, fields?: object) => Promise<unknown>;
}[] = [
  {
    type: "mention",
    send: (text, fields) =>
      create(alice, messagesPath(), text, { mentions: [bob.actor], ...fields }),
  },
  {
    type: "reply",
    send: async (text, fields) => {
      const { id } = await create(bob, messagesPath(), "parent", { mentions: [] });
      return create(alice, messagesPath(), text, {
        mentions: [],
        reference: { type: "reply", id },
        ...fields,
      });
    },
  },
  {
    type: "message",
    send: (text, fields) => create(alice, messagesPath(), text, { mentions: [], ...fields }),
  },
  { type: "dm", send: (text, fields) => create(alice, dmPath(), text, fields) },
];

const EMOJI = "😀";
const CASES: { name: string; text: string; body: string }[] = [
  { name: "120 BMP characters are sent whole", text: "x".repeat(120), body: "x".repeat(120) },
  { name: "121 BMP characters are cut", text: "x".repeat(121), body: `${"x".repeat(119)}…` },
  {
    name: "120 astral characters are sent whole",
    text: EMOJI.repeat(120),
    body: EMOJI.repeat(120),
  },
  {
    name: "121 astral characters are cut",
    text: EMOJI.repeat(121),
    body: `${EMOJI.repeat(119)}…`,
  },
  {
    name: "an astral character across the cut is not split",
    text: `${"x".repeat(118)}${EMOJI}yz`,
    body: `${"x".repeat(118)}${EMOJI}…`,
  },
  { name: "an unpaired surrogate is replaced", text: "a\ud83db", body: "a�b" },
  {
    name: "an unpaired surrogate at the cut is replaced",
    text: `${"x".repeat(118)}\ud83dyz`,
    body: `${"x".repeat(118)}�…`,
  },
];

describe("a push body is at most 120 Unicode code points (§10.3)", () => {
  for (const { type, send } of SENDERS) {
    for (const { name, text, body } of CASES) {
      test(`${type}: ${name}`, async () => {
        const payload = PushPayloadSchema.parse(await pushedBy(() => send(text)));
        expect(payload.data.type).toBe(type);
        expect(payload.body).toBe(body);
      });
    }
  }
});

describe("a push body is the message without its markup (§10.3)", () => {
  for (const { type, send } of SENDERS) {
    test(`${type}: text/html is sent as its text`, async () => {
      const content = { mime: "text/html", text: "<p title='x'>a &amp; <b>b</b></p><p>c</p>" };
      const payload = PushPayloadSchema.parse(await pushedBy(() => send("", { content })));
      expect(payload.body).toBe("a & b c");
    });

    test(`${type}: text/markdown is sent as written`, async () => {
      const content = { mime: "text/markdown", text: "# a\n\n**b** <c>" };
      const payload = PushPayloadSchema.parse(await pushedBy(() => send("", { content })));
      expect(payload.body).toBe("# a **b** <c>");
    });
  }
});

describe("a push title names the author (§10.3)", () => {
  const PREFIX = {
    mention: "New mention from ",
    reply: "New reply from ",
    message: "New message from ",
    dm: "",
  };
  const remote = { actor: "alice@remote.test" };

  for (const { type, send } of SENDERS) {
    test(`${type}: a local author`, async () => {
      const payload = PushPayloadSchema.parse(await pushedBy(() => send("hi")));
      expect(payload.title).toBe(`${PREFIX[type]}alice`);
    });
  }

  for (const type of ["mention", "reply", "message"] as const) {
    test(`${type}: a remote author of the same handle is the full actor`, async () => {
      const { message } = createMessage(b.db, b.config, {
        ...ids,
        author: remote.actor,
        type: "message",
        content: { mime: "text/plain", text: "hi" },
      });
      const source = {
        kind: "channel",
        type,
        channelId: ids.channelId,
        messageId: message.id,
      } as const;
      expect(await titleOf(source)).toBe(`${PREFIX[type]}alice@remote.test`);
    });
  }

  test("dm: a remote author of the same handle is the full actor", async () => {
    const dmId = deriveDmId(remote.actor, bob.actor);
    const { message } = storeDmMessage(b.db, b.config, {
      owner: "bob",
      dmId,
      author: remote.actor,
      content: { mime: "text/plain", text: "hi" },
    });
    expect(await titleOf({ kind: "dm", dmId, messageId: message.id })).toBe("alice@remote.test");
  });

  async function titleOf(source: PushSource): Promise<string> {
    const push = () => sendPushToRecipient(offlineDeps(b.db, b.config), bob.actor, source);
    return PushPayloadSchema.parse(await pushedBy(push)).title;
  }
});

describe("the preview is made once per message", () => {
  const recipients: Signer[] = [];
  beforeAll(async () => {
    for (const handle of ["carol", "dave", "erin"]) {
      const recipient = await registerUserWithKey(b, handle);
      addMember(b, ids.groupId, recipient, "member");
      const { keys } = createPushReceiver();
      const endpoint = `${PUSH_ORIGIN}/${handle}`;
      addSubscription(b.db, { handle, keyId: recipient.keyId }, { endpoint, keys });
      recipients.push(recipient);
    }
  });

  for (const { live, previews } of [
    { live: 0, previews: 1 },
    { live: 1, previews: 0 },
  ]) {
    test(`three recipients, each with ${live} live connections: previews made = ${previews}`, async () => {
      const { message } = createMessage(b.db, b.config, {
        ...ids,
        author: alice.actor,
        type: "message",
        content: { mime: "text/plain", text: "hello" },
      });
      // A preview starts by reading the stored content, and nothing else here does.
      const read = spyOn(ContentSchema, "parse");
      const { urls } = await withRecordingGlobalFetch(
        () => new Response(null, { status: 201 }),
        async () => {
          fireMessageNotifications(
            b.db,
            b.config,
            { publishToActor() {}, liveConnectionCount: () => live },
            {
              text: "hello",
              mentions: recipients.map((r) => r.actor),
              author: alice.actor,
              sourceMessageId: message.id,
              channelId: ids.channelId,
              groupId: ids.groupId,
            },
          );
          // Bob's is the `all`-mode push of the same message, so four in all.
          await Bun.sleep(live > 0 ? 100 : 0);
          const deadline = Date.now() + 3000;
          const delivered = () =>
            [...recipients.map((r) => r.actor.split("@")[0] ?? ""), "bob"].every(
              (handle) => (listSubscriptions(b.db, handle)[0]?.lastDeliveredAt ?? 0) > 0,
            );
          while (live === 0 && !delivered() && Date.now() < deadline) await Bun.sleep(5);
        },
      );
      const made = read.mock.calls.length;
      read.mockRestore();
      expect(urls).toHaveLength(live > 0 ? 0 : 4);
      expect(made).toBe(previews);
    });
  }

  test("again only if the content changed", async () => {
    const source = storeDmSource(b.db, b.config, "bob");
    const memo: PreviewMemo = {};
    const push = () =>
      sendPushToRecipient(offlineDeps(b.db, b.config), bob.actor, source, memo, async () => ({
        status: 201,
      }));
    await push();
    const first = memo.last;
    expect(first?.preview).toBe("hello");
    await push();
    expect(memo.last).toBe(first);
    b.db.sqlite
      .prepare("UPDATE dm_messages SET content = ? WHERE id = ?")
      .run('{"mime":"text/plain","text":"bye"}', source.messageId);
    await push();
    expect(memo.last?.preview).toBe("bye");
  });
});
