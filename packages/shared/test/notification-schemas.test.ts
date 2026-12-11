/**
 * The notification feed's schemas (a provider-local extension, §10.1): split
 * from `schemas.test.ts`, which holds the spec's sample and reject fixtures.
 */
import { describe, expect, test } from "bun:test";
import {
  NotificationCreatedEventSchema,
  NotificationSchema,
  NotificationsMarkRequestSchema,
  NotificationsMarkResponseSchema,
  NotificationsResponseSchema,
  WsNotificationCreatedSchema,
  isKnownWsType,
} from "../src/schemas/index.ts";

describe("notifications-feed schemas (provider-local extension)", () => {
  const sample = {
    id: "ntf_abc",
    type: "mention",
    sourceMessageId: "msg_1",
    channelId: "chn_1",
    groupId: "grp_1",
    author: "bob@b.test",
    createdAt: "2026-01-01T12:00:00Z",
  };

  test("a notification parses (seen/read optional)", () => {
    expect(NotificationSchema.safeParse(sample).success).toBe(true);
    expect(
      NotificationSchema.safeParse({ ...sample, seenAt: "2026-01-01T12:01:00Z" }).success,
    ).toBe(true);
  });

  test("an invalid type is rejected", () => {
    expect(NotificationSchema.safeParse({ ...sample, type: "bogus" }).success).toBe(false);
  });

  test("the GET response parses + preserves unknown keys (§2.3)", () => {
    const r = NotificationsResponseSchema.safeParse({
      items: [{ ...sample, future: "x" }],
      counts: { mention: 1, reply: 0 },
      nextCursor: "cur_1",
      extra: 9,
    });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).extra).toBe(9);
  });

  const missed = {
    id: "ntf_m1",
    type: "missedCall",
    callId: "call_9",
    dmId: `dm_${"a".repeat(64)}`,
    author: "bob@b.test",
    video: true,
    createdAt: "2026-01-01T12:00:00Z",
  };

  test("the GET response admits missedCall entries beside channel entries (§10.1)", () => {
    const r = NotificationsResponseSchema.safeParse({
      items: [missed, sample],
      counts: { mention: 1, reply: 0, missedCall: 1 },
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.items[0]).toMatchObject({ type: "missedCall", dmId: missed.dmId, video: true });
      expect(r.data.counts.missedCall).toBe(1);
    }
  });

  test("a missedCall entry missing its dmId is refused", () => {
    const { dmId: _, ...noDm } = missed;
    expect(
      NotificationsResponseSchema.safeParse({ items: [noDm], counts: { mention: 0, reply: 0 } })
        .success,
    ).toBe(false);
  });

  test("notification.created carries a missedCall entry", () => {
    expect(NotificationCreatedEventSchema.safeParse({ notification: missed }).success).toBe(true);
    expect(
      WsNotificationCreatedSchema.safeParse({
        id: "evt_1",
        type: "notification.created",
        ts: "2026-01-01T12:00:00Z",
        data: { notification: missed },
      }).success,
    ).toBe(true);
  });

  test("the mark request accepts omitted/empty/explicit ids", () => {
    expect(NotificationsMarkRequestSchema.safeParse({}).success).toBe(true);
    expect(NotificationsMarkRequestSchema.safeParse({ ids: [] }).success).toBe(true);
    expect(NotificationsMarkRequestSchema.safeParse({ ids: ["ntf_1"] }).success).toBe(true);
  });

  test("the mark request accepts an id that can name no entry (§10.1: ignored)", () => {
    expect(NotificationsMarkRequestSchema.safeParse({ ids: [""] }).success).toBe(true);
  });

  test("the mark request rejects null ids, a non-string id and non-array ids", () => {
    for (const ids of [null, [5], ["ntf_1", 5], [null], "ntf_1", {}]) {
      expect(NotificationsMarkRequestSchema.safeParse({ ids }).success).toBe(false);
    }
  });

  test("the mark request rejects a non-object body", () => {
    for (const body of [null, [], "ntf_1"]) {
      expect(NotificationsMarkRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  test("the mark response parses", () => {
    expect(
      NotificationsMarkResponseSchema.safeParse({ affected: 2, counts: { mention: 0, reply: 1 } })
        .success,
    ).toBe(true);
  });

  test("the notification.created event payload + WS frame parse", () => {
    expect(NotificationCreatedEventSchema.safeParse({ notification: sample }).success).toBe(true);
    const frame = WsNotificationCreatedSchema.safeParse({
      id: "evt_1",
      type: "notification.created",
      ts: "2026-01-01T12:00:00Z",
      data: { notification: sample },
    });
    expect(frame.success).toBe(true);
  });

  test("notification.created is a known WS type", () => {
    expect(isKnownWsType("notification.created")).toBe(true);
  });
});
