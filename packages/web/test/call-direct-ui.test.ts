/**
 * The pure parts of direct calls (§9.7, §10.1) the UI stands on:
 *
 *  - glare's order: refs compared in UTF-8 byte order, the lower one yields;
 *  - a DM's call buttons: hidden unless the other person's provider advertises
 *    `directCalls` (read from its discovery document), disabled while this
 *    tab holds that conversation's call;
 *  - how a direct call's end reads in its conversation;
 *  - `missedCall` feed entries: parsed by the widened schema, counted, and
 *    linked to their conversation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type FeedNotification,
  NotificationsResponseSchema,
  generateKeyPair,
} from "@forumall/shared";

import { notificationLabel, notificationTarget } from "../src/components/dms/notification-entry.ts";
import { directCallSupportOf, providerDirectCalls } from "../src/lib/calls/call-api.ts";
import type { CallView } from "../src/lib/calls/call-controller.ts";
import {
  compareRefs,
  directCallButtons,
  directNoteText,
  yieldsInGlare,
} from "../src/lib/calls/direct-call.ts";
import { noLocalTracks } from "../src/lib/calls/local-media.ts";
import {
  applyNotificationCreated,
  clearNotifications,
  notificationsFor,
  unseenCountFor,
} from "../src/stores/notifications.ts";

const DM = `dm_${"b".repeat(64)}`;

function discovery(calls?: Record<string, unknown>): unknown {
  return {
    provider: {
      domain: "b.example",
      protocolVersion: "0.1.0",
      software: { name: "forumall", version: "1.0.0" },
      contact: "admin@b.example",
      authentication: { login_endpoint: "https://b.example/api/auth/login" },
      publicKeys: [
        { key_id: "pk_1", algorithm: "Ed25519", public_key: generateKeyPair().publicKey },
      ],
    },
    capabilities: calls ? { calls } : {},
  };
}

const MESH = { mesh: { maxParticipants: 8, maxVideoTracks: 4 } };

function idleView(extra: Partial<CallView> = {}): CallView {
  return {
    phase: "idle",
    target: null,
    call: null,
    session: null,
    self: null,
    muted: false,
    deafened: false,
    sendingMicrophone: false,
    pushToTalk: false,
    talking: false,
    local: noLocalTracks(),
    remote: [],
    connections: {},
    error: null,
    ended: null,
    answeredAt: null,
    rings: [],
    directNotes: {},
    ...extra,
  };
}

describe("glare order (§9.7)", () => {
  test("byte order of the UTF-8 refs; the lower ref yields", () => {
    expect(compareRefs("alice@a.com", "bob@b.com")).toBeLessThan(0);
    expect(compareRefs("bob@b.com", "alice@a.com")).toBeGreaterThan(0);
    expect(compareRefs("bob@b.com", "bob@b.com")).toBe(0);
    // A prefix sorts first.
    expect(compareRefs("bob@b.co", "bob@b.com")).toBeLessThan(0);
    expect(yieldsInGlare("alice@a.com", "bob@b.com")).toBe(true);
    expect(yieldsInGlare("bob@b.com", "alice@a.com")).toBe(false);
  });

  test("bytes, not UTF-16 code units: U+FF5E sorts before U+1F600", () => {
    // UTF-16: 0xFF5E > 0xD83D (the surrogate); UTF-8: EF BD 9E < F0 9F 98 80.
    expect(compareRefs("～", "\u{1F600}")).toBeLessThan(0);
    expect("～" < "\u{1F600}").toBe(false);
  });
});

describe("a DM's call buttons", () => {
  test("hidden unless the other person's provider advertises directCalls", () => {
    expect(directCallButtons(undefined, idleView(), DM)).toBe("hidden");
    expect(directCallButtons({ directCalls: false }, idleView(), DM)).toBe("hidden");
    expect(directCallButtons({ directCalls: true }, idleView(), DM)).toBe("enabled");
  });

  test("disabled while this tab holds that conversation's call, offered in another's", () => {
    const inCall = idleView({
      phase: "active",
      target: {
        kind: "direct",
        host: "b.example",
        dmId: DM,
        peer: "bob@b.example",
        role: "caller",
      },
    });
    expect(directCallButtons({ directCalls: true }, inCall, DM)).toBe("inCall");
    expect(directCallButtons({ directCalls: true }, inCall, `dm_${"c".repeat(64)}`)).toBe(
      "enabled",
    );
  });

  test("directCalls is read from the discovery document", () => {
    expect(directCallSupportOf(discovery())).toEqual({ directCalls: false, ringSeconds: null });
    expect(directCallSupportOf(discovery(MESH))).toEqual({ directCalls: false, ringSeconds: null });
    expect(directCallSupportOf(discovery({ ...MESH, directCalls: true, ringSeconds: 30 }))).toEqual(
      { directCalls: true, ringSeconds: 30 },
    );
    expect(directCallSupportOf({ nonsense: true })).toEqual({
      directCalls: false,
      ringSeconds: null,
    });
  });

  test("providerDirectCalls fetches the provider's discovery; a failure is no calls", async () => {
    const asked: string[] = [];
    const serve = (body: unknown, status = 200) =>
      (async (url: string) => {
        asked.push(url);
        return new Response(JSON.stringify(body), { status });
      }) as unknown as typeof fetch;
    const doc = discovery({ ...MESH, directCalls: true, ringSeconds: 45 });
    expect(await providerDirectCalls("b.example", serve(doc))).toEqual({
      directCalls: true,
      ringSeconds: 45,
    });
    expect(asked.at(-1)).toBe("https://b.example/.well-known/ofscp-provider");
    expect((await providerDirectCalls("b.example", serve(doc, 500))).directCalls).toBe(false);
    const broken = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    expect((await providerDirectCalls("b.example", broken)).directCalls).toBe(false);
  });
});

describe("a direct call's end in its conversation", () => {
  const note = (reason: string, extra: Record<string, unknown> = {}) => ({
    dmId: DM,
    callId: "call_1",
    direction: "incoming" as const,
    peer: "bob@b.example",
    reason,
    video: false,
    at: 0,
    ...extra,
  });

  test("missed, declined, cancelled, ended with its length", () => {
    expect(directNoteText(note("missed"))).toBe("Missed call");
    expect(directNoteText(note("cancelled", { video: true }))).toBe("Missed video call");
    expect(directNoteText(note("missed", { direction: "outgoing" }))).toBe("No answer");
    expect(directNoteText(note("cancelled", { direction: "outgoing" }))).toBe("Call cancelled");
    expect(directNoteText(note("declined"))).toBe("Declined");
    expect(directNoteText(note("left", { duration: 192 }))).toBe("Call ended · 3:12");
    expect(directNoteText(note("left"))).toBe("Call ended");
    expect(directNoteText(note("answeredElsewhere"))).toBe("Answered on another device");
    expect(directNoteText(note("disconnected", { duration: 5 }))).toBe("Call dropped · 0:05");
  });
});

describe("missedCall feed entries (§10.1)", () => {
  afterEach(() => clearNotifications());

  const missed: FeedNotification = {
    id: "ntf_m1",
    type: "missedCall",
    callId: "call_9",
    dmId: DM,
    author: "bob@b.example",
    video: true,
    createdAt: "2026-12-10T12:00:00Z",
  };
  const mention: FeedNotification = {
    id: "ntf_1",
    type: "mention",
    sourceMessageId: "msg_1",
    channelId: "chn_1",
    groupId: "grp_1",
    author: "ann@a.example",
    createdAt: "2026-12-10T11:00:00Z",
  };

  test("the feed page parses with missedCall entries beside channel entries", () => {
    const page = NotificationsResponseSchema.parse({
      items: [missed, mention],
      counts: { mention: 1, reply: 0, missedCall: 1 },
    });
    expect(page.items.map((n) => n.type)).toEqual(["missedCall", "mention"]);
  });

  test("a live one is listed and counted, once", () => {
    applyNotificationCreated(missed);
    applyNotificationCreated(missed);
    applyNotificationCreated(mention);
    expect(notificationsFor("missedCall").map((n) => n.id)).toEqual(["ntf_m1"]);
    expect(unseenCountFor("missedCall")).toBe(1);
    expect(unseenCountFor("mention")).toBe(1);
  });

  test("its row says what was missed and leads to the conversation", () => {
    expect(notificationLabel(missed)).toBe("Missed video call");
    expect(notificationLabel({ ...missed, video: false })).toBe("Missed voice call");
    expect(notificationTarget(missed)).toBe(`/dms/${DM}`);
    expect(notificationLabel(mention)).toBe("mentioned you");
    expect(notificationTarget(mention)).toBe("/groups/grp_1");
  });
});
