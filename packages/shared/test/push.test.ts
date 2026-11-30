import { describe, expect, test } from "bun:test";

import {
  PushPayloadSchema,
  PushPublicKeyResponseSchema,
  PushSubscribeRequestSchema,
  PushUnsubscribeRequestSchema,
} from "../src/schemas/push.ts";

describe("PushSubscribeRequestSchema", () => {
  const valid = {
    endpoint: "https://push.example.net/push/abc",
    keys: { p256dh: "BAAA…", auth: "BTBZ…" },
  };

  test("accepts a well-formed subscription", () => {
    expect(PushSubscribeRequestSchema.parse(valid)).toMatchObject(valid);
  });

  test("preserves unknown fields (passthrough, §2.3)", () => {
    const parsed = PushSubscribeRequestSchema.parse({ ...valid, expirationTime: null });
    expect((parsed as Record<string, unknown>).expirationTime).toBeNull();
  });

  test("rejects a non-URL endpoint", () => {
    expect(PushSubscribeRequestSchema.safeParse({ ...valid, endpoint: "not a url" }).success).toBe(
      false,
    );
  });

  test("rejects missing keys", () => {
    expect(PushSubscribeRequestSchema.safeParse({ endpoint: valid.endpoint }).success).toBe(false);
    expect(
      PushSubscribeRequestSchema.safeParse({
        endpoint: valid.endpoint,
        keys: { p256dh: "x" },
      }).success,
    ).toBe(false);
  });
});

describe("PushUnsubscribeRequestSchema", () => {
  test("accepts an endpoint URL", () => {
    expect(
      PushUnsubscribeRequestSchema.parse({ endpoint: "https://push.example.net/x" }).endpoint,
    ).toBe("https://push.example.net/x");
  });

  test("rejects a non-URL endpoint", () => {
    expect(PushUnsubscribeRequestSchema.safeParse({ endpoint: "nope" }).success).toBe(false);
  });
});

describe("PushPublicKeyResponseSchema", () => {
  test("accepts a public key string", () => {
    expect(PushPublicKeyResponseSchema.parse({ publicKey: "BAAA" }).publicKey).toBe("BAAA");
  });

  test("rejects an empty key", () => {
    expect(PushPublicKeyResponseSchema.safeParse({ publicKey: "" }).success).toBe(false);
  });
});

describe("PushPayloadSchema body (§10.3: at most 120 Unicode code points)", () => {
  // ofscp's `push-payload.long-body.invalid.json`, inlined so the rule is tested
  // whichever spec revision is checked out.
  const longBody = {
    title: "New mention from alice",
    body: "x".repeat(121),
    tag: "chan:grp_1",
    data: {
      type: "mention",
      groupId: "grp_1",
      channelId: "chn_general",
      messageId: "msg_999",
    },
  };
  const accepts = (body: string) => PushPayloadSchema.safeParse({ ...longBody, body }).success;

  test("the spec's long-body sample is rejected, for its body alone", () => {
    const result = PushPayloadSchema.safeParse(longBody);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([["body"]]);
  });

  test("120 code points are accepted and 121 rejected, BMP and astral alike", () => {
    for (const unit of ["x", "é", "😀"]) {
      expect(accepts(unit.repeat(120))).toBe(true);
      expect(accepts(unit.repeat(121))).toBe(false);
    }
    expect(accepts(`${"x".repeat(119)}😀`)).toBe(true);
    expect(accepts(`${"x".repeat(120)}😀`)).toBe(false);
    expect(accepts("")).toBe(true);
  });
});
