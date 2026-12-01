/**
 * A push payload's `body` is at most 120 Unicode code points (§10.3), whichever
 * route sends it: a channel mention, reply or message, or a DM. Each push is produced by
 * the real route and decrypted with the subscription's keys, so what is
 * asserted is what a browser would get.
 *
 * The only thing replaced is the global `fetch` for the push host (an IP
 * literal, so the egress guard needs no DNS).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageSchema, PushPayloadSchema, deriveDmId } from "@forumall/shared";

import { fireMessageNotifications } from "../src/provider/message-notifications.ts";
import { setPref } from "../src/provider/notification-prefs.ts";
import { addSubscription } from "../src/provider/push.ts";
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
  addSubscription(b.db, "bob", { endpoint: `${PUSH_ORIGIN}/bob`, keys: receiver.keys });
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
const SENDERS: { type: string; send: (text: string) => Promise<unknown> }[] = [
  {
    type: "mention",
    send: (text) => create(alice, messagesPath(), text, { mentions: [bob.actor] }),
  },
  {
    type: "reply",
    send: async (text) => {
      const { id } = await create(bob, messagesPath(), "parent", { mentions: [] });
      return create(alice, messagesPath(), text, {
        mentions: [],
        reference: { type: "reply", id },
      });
    },
  },
  { type: "message", send: (text) => create(alice, messagesPath(), text, { mentions: [] }) },
  { type: "dm", send: (text) => create(alice, dmPath(), text) },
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

describe("the preview is made once per message", () => {
  const recipients: Signer[] = [];
  beforeAll(async () => {
    for (const handle of ["carol", "dave", "erin"]) {
      const recipient = await registerUserWithKey(b, handle);
      addMember(b, ids.groupId, recipient, "member");
      recipients.push(recipient);
    }
  });

  for (const { live, previews } of [
    { live: 0, previews: 1 },
    { live: 1, previews: 0 },
  ]) {
    test(`three recipients, each with ${live} live connections: previews made = ${previews}`, () => {
      // `mentions` is given, so only the preview reads the text: by iterating it.
      let iterations = 0;
      const text: unknown = {
        *[Symbol.iterator]() {
          iterations += 1;
          yield* "hello";
        },
      };
      const notified = fireMessageNotifications(
        b.db,
        b.config,
        { publishToActor() {}, liveConnectionCount: () => live },
        {
          text: text as string,
          mentions: recipients.map((r) => r.actor),
          author: alice.actor,
          sourceMessageId: `once-${live}`,
          channelId: ids.channelId,
          groupId: ids.groupId,
        },
      );
      expect(notified.filter((n) => n.type === "mention")).toHaveLength(3);
      expect(iterations).toBe(previews);
    });
  }
});
