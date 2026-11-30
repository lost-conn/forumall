/**
 * `MessageCreate` (ofscp#23, §7.1) and the full-`Message` events: the body
 * shared by `POST …/messages` and the WS `message.create` command, and the
 * `message.created` / `message.updated` / `dm.message` events that now carry the
 * canonical `BaseMessage`. Inline vectors, so these hold whatever ofscp revision
 * the sibling checkout is at; the ofscp samples are checked in schemas.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { readMessageReference, withReadableReference } from "../src/message-reference.ts";
import {
  DmConversationPointerRequestSchema,
  DmMessageCreateBodySchema,
  DmMessageCreateRequestSchema,
  MessageCreateRequestSchema,
  MessageSchema,
  WsDmMessageSchema,
  WsMessageCreateSchema,
  WsMessageCreatedSchema,
  WsMessageUpdatedSchema,
} from "../src/schemas/index.ts";

const content = { mime: "text/plain", text: "hi" };
const attachment = {
  id: "att_1",
  mime: "image/png",
  url: "https://cdn.a.com/att_1.png",
  size: 20480,
  width: 1024,
  height: 768,
};
const fullMessage = {
  id: "msg_1",
  clientMessageId: "cmsg_1",
  author: "alice@a.com",
  type: "memo",
  content,
  attachments: [attachment],
  tags: ["#design"],
  createdAt: "2026-01-01T12:00:00Z",
  permissions: { editUntil: "2026-01-01T13:00:00Z" },
  metadata: [],
};
const envelope = (type: string, data: unknown) => ({
  id: "evt_1",
  type,
  ts: "2026-01-01T12:00:00Z",
  data,
});

describe("DmMessageCreateRequestSchema (§7.4)", () => {
  // ofscp tests/dm-message-create-request.reference-not-reply.invalid.json (lost-conn/ofscp#48).
  const referenceNotReply = {
    clientMessageId: "cmsg_dm_002",
    to: "bob@b.com",
    content: { text: "see this", mime: "text/plain" },
    reference: { type: "message", id: "msg_77" },
  };

  test("a reference is a reply; extra fields pass through", () => {
    expect(DmMessageCreateRequestSchema.safeParse(referenceNotReply).success).toBe(false);
    const reply = {
      ...referenceNotReply,
      future: true,
      reference: { type: "reply", id: "msg_77", provider: "b.com", note: "n" },
    };
    expect<unknown>(DmMessageCreateRequestSchema.parse(reply)).toEqual(reply);
    const { reference: _, ...plain } = referenceNotReply;
    expect(DmMessageCreateRequestSchema.safeParse(plain).success).toBe(true);
  });

  test("the body parsed before the duplicate lookup differs only in the reference's type", () => {
    expect(DmMessageCreateBodySchema.safeParse(referenceNotReply).success).toBe(true);
    for (const reference of [{ type: "" }, { id: "msg/1" }, { provider: "B.COM" }]) {
      const body = {
        ...referenceNotReply,
        reference: { ...referenceNotReply.reference, type: "reply", ...reference },
      };
      expect(DmMessageCreateBodySchema.safeParse(body).success).toBe(false);
      expect(DmMessageCreateRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe("MessageCreateRequestSchema (§7.1 MessageCreate)", () => {
  test("only content is required; every optional field is accepted", () => {
    expect(MessageCreateRequestSchema.safeParse({ content }).success).toBe(true);
    const full = MessageCreateRequestSchema.parse({
      clientMessageId: "cmsg_1",
      type: "article",
      content,
      attachments: [attachment],
      reference: { type: "reply", id: "msg_0" },
      tags: ["#intro"],
      metadata: [{ schema: "https://x.example/meta/v1", version: "1", data: { a: 1 } }],
      futureField: true,
    });
    expect(full.type).toBe("article");
    expect((full as Record<string, unknown>).futureField).toBe(true);
    // A reference may name the provider holding its parent (§7.2).
    const reply = MessageCreateRequestSchema.parse({
      content,
      reference: { type: "reply", id: "msg_0", provider: "b.com:8443" },
    });
    expect(reply.reference?.provider).toBe("b.com:8443");
  });

  test("rejects a body that does not match the schema", () => {
    const bad: Record<string, unknown>[] = [
      {},
      { content: { mime: "text/plain" } },
      { content, type: "poll" },
      { content, clientMessageId: "" },
      { content, attachments: {} },
      { content, attachments: [{ id: "att_1", mime: "image/png" }] },
      { content, attachments: [{ ...attachment, url: "http://cdn.a.com/x.png" }] },
      { content, reference: { type: "reply" } },
      // `reference.id` is a LocalId; `reference.provider` a ProviderAuthority.
      { content, reference: { type: "reply", id: "msg/0" } },
      { content, reference: { type: "reply", id: "msg_0", provider: "A.COM" } },
      { content, reference: { type: "reply", id: "msg_0", provider: "https://a.com" } },
      { content, reference: { type: "reply", id: "msg_0", provider: 7 } },
      { content, tags: ["#ok", 7] },
      { content, metadata: [{ schema: "x" }] },
    ];
    for (const body of bad) {
      expect({ body, ok: MessageCreateRequestSchema.safeParse(body).success }).toEqual({
        body,
        ok: false,
      });
    }
  });

  test("the §4.4.3 signing vector signs a valid create body", () => {
    const vectorPath = new URL("../../../../ofscp/tests/signing-vector.json", import.meta.url);
    const vector = JSON.parse(readFileSync(fileURLToPath(vectorPath), "utf8")) as {
      request: { method: string; path: string; body: string };
    };
    expect(vector.request.method).toBe("POST");
    expect(vector.request.path).toMatch(/^\/api\/groups\/[^/]+\/channels\/[^/]+\/messages$/);
    expect(MessageCreateRequestSchema.safeParse(JSON.parse(vector.request.body)).success).toBe(
      true,
    );
  });
});

describe("WsMessageCreateSchema (message.create = MessageCreate + target)", () => {
  test("carries every MessageCreate field beside groupId / channelId", () => {
    const frame = envelope("message.create", {
      groupId: "grp_1",
      channelId: "chn_1",
      clientMessageId: "cmsg_1",
      type: "memo",
      content,
      attachments: [attachment],
      reference: { type: "reply", id: "msg_0" },
      tags: ["#intro"],
      metadata: [],
    });
    const parsed = WsMessageCreateSchema.parse(frame);
    expect(parsed.data.attachments?.[0]?.width).toBe(1024);
    expect(parsed.data.reference?.id).toBe("msg_0");
  });

  test("requires the target and validates the body fields", () => {
    expect(WsMessageCreateSchema.safeParse(envelope("message.create", { content })).success).toBe(
      false,
    );
    const target = { groupId: "grp_1", channelId: "chn_1" };
    for (const extra of [{ type: "poll" }, { attachments: [{}] }, { tags: "x" }]) {
      const frame = envelope("message.create", { ...target, content, ...extra });
      expect(WsMessageCreateSchema.safeParse(frame).success).toBe(false);
    }
  });
});

describe("events carry the full Message (§7.1, §7.4)", () => {
  const compact = {
    id: "msg_1",
    clientMessageId: "cmsg_1",
    author: "alice@a.com",
    createdAt: "2026-01-01T12:00:00Z",
    content,
  };
  const channelData = (message: unknown) => ({
    groupId: "grp_1",
    channelId: "chn_1",
    cursor: "c1",
    message,
  });
  const dmData = (message: unknown) => ({
    dmId: `dm_${"a".repeat(64)}`,
    cursor: "c1",
    message,
  });

  test("message.created / message.updated / dm.message accept a full Message", () => {
    expect(
      WsMessageCreatedSchema.safeParse(envelope("message.created", channelData(fullMessage)))
        .success,
    ).toBe(true);
    const edited = { ...fullMessage, editedAt: "2026-01-01T12:05:00Z" };
    expect(
      WsMessageUpdatedSchema.safeParse(envelope("message.updated", channelData(edited))).success,
    ).toBe(true);
    expect(
      WsDmMessageSchema.safeParse(
        envelope("dm.message", dmData({ ...fullMessage, type: "message" })),
      ).success,
    ).toBe(true);
  });

  test("a duplicate-create answer may omit the cursor", () => {
    const { cursor: _cursor, ...noCursor } = channelData(fullMessage);
    expect(WsMessageCreatedSchema.safeParse(envelope("message.created", noCursor)).success).toBe(
      true,
    );
  });

  test("the pre-#23 compact message is rejected", () => {
    expect(
      WsMessageCreatedSchema.safeParse(envelope("message.created", channelData(compact))).success,
    ).toBe(false);
    expect(
      WsMessageUpdatedSchema.safeParse(envelope("message.updated", channelData(compact))).success,
    ).toBe(false);
    expect(WsDmMessageSchema.safeParse(envelope("dm.message", dmData(compact))).success).toBe(
      false,
    );
  });

  test("MessageSchema carries the clientMessageId echo (non-empty when present)", () => {
    expect(MessageSchema.parse(fullMessage).clientMessageId).toBe("cmsg_1");
    const { clientMessageId: _omit, ...without } = fullMessage;
    expect(MessageSchema.safeParse(without).success).toBe(true);
    expect(MessageSchema.safeParse({ ...fullMessage, clientMessageId: "" }).success).toBe(false);
  });
});

describe("a malformed reference: rejected in a request, absent when read (§2.3, §5.3)", () => {
  const message = MessageSchema.parse(fullMessage);
  const good = { type: "reply", id: "msg_0", provider: "b.com" };
  const malformed: unknown[] = [
    { ...good, id: "optimistic:cmsg_1" },
    { ...good, provider: "https://b.com" },
    { ...good, provider: 7 },
    { type: "reply" },
    "msg_0",
  ];

  test("malformed", () => {
    for (const reference of malformed) {
      const bad = { ...fullMessage, reference };
      expect(MessageCreateRequestSchema.safeParse({ content, reference }).success).toBe(false);
      const pointer = { with: "bob@b.com", lastMessage: bad };
      expect(DmConversationPointerRequestSchema.safeParse(pointer).success).toBe(false);
      expect(MessageSchema.parse(bad)).toEqual(message);
      expect(readMessageReference(reference)).toBeUndefined();
    }
  });

  test("a valid one is kept as given; one with a non-canonical provider is not usable", () => {
    const reply = { ...message, reference: good };
    expect(MessageSchema.parse(reply).reference).toEqual(good);
    expect(readMessageReference(good)).toEqual(good);
    expect(withReadableReference(reply)).toEqual(reply);
    const nonCanonical = { ...good, provider: "b.com." };
    expect(readMessageReference(nonCanonical)).toBeUndefined();
    const read = withReadableReference({ ...message, reference: nonCanonical });
    expect("reference" in read).toBe(false);
  });
});
