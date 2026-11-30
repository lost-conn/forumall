/**
 * `Hub.publishToChannelsAndActors` (the group-scoped fan-out behind §5.7
 * `member.updated`), on the hub alone with fake sockets:
 *  - one frame per connection, however many of the channels it is subscribed
 *    to and whether or not it is also an addressed actor;
 *  - `subscriberMay` drops the channel subscribers it refuses (asked once per
 *    actor) but never the addressed actors' own connections;
 *  - the delivery gate still applies per channel.
 */
import { describe, expect, test } from "bun:test";

import { Hub, type HubConnection } from "../src/provider/ws-hub.ts";

interface FakeConn extends HubConnection {
  readonly frames: { type: string; data?: unknown }[];
}

function conn(hub: Hub, actor: string, channels: string[]): FakeConn {
  const frames: { type: string; data?: unknown }[] = [];
  const c: FakeConn = {
    actor,
    frames,
    subscriptions: new Set<string>(),
    socket: { send: (data: string) => frames.push(JSON.parse(data)) },
  };
  hub.add(c);
  hub.subscribe(c, channels);
  return c;
}

const event = { type: "member.updated", data: { groupId: "grp_1" } };
const updates = (c: FakeConn) => c.frames.filter((f) => f.type === "member.updated").length;

describe("Hub.publishToChannelsAndActors", () => {
  test("one frame per connection across channels and the addressed actor", () => {
    const hub = new Hub();
    const watcher = conn(hub, "w@x", ["chn_a", "chn_b"]);
    const member = conn(hub, "m@x", ["chn_a", "chn_b"]);
    const memberIdle = conn(hub, "m@x", []);
    const stranger = conn(hub, "s@x", ["chn_other"]);

    hub.publishToChannelsAndActors({ channelIds: ["chn_a", "chn_b"], actors: ["m@x"] }, event);

    expect([watcher, member, memberIdle, stranger].map(updates)).toEqual([1, 1, 1, 0]);
  });

  test("subscriberMay filters channel subscribers, once per actor, never the addressed actor", () => {
    const hub = new Hub();
    const reader = conn(hub, "reader@x", ["chn_a", "chn_b"]);
    const readerToo = conn(hub, "reader@x", ["chn_a"]);
    const listed = conn(hub, "listed@x", ["chn_a"]);
    const member = conn(hub, "m@x", ["chn_a"]);
    const asked: string[] = [];

    hub.publishToChannelsAndActors(
      {
        channelIds: ["chn_a", "chn_b"],
        subscriberMay: (actor) => {
          asked.push(actor);
          return actor === "listed@x";
        },
        actors: ["m@x"],
      },
      event,
    );

    expect([reader, readerToo, listed, member].map(updates)).toEqual([0, 0, 1, 1]);
    expect(asked.sort()).toEqual(["listed@x", "m@x", "reader@x"]);
  });

  test("the delivery gate applies per channel: a subscriber that lost access is revoked, not sent", () => {
    const hub = new Hub();
    hub.setDeliveryGate((channelId) =>
      channelId === "chn_private" ? (actor) => actor !== "gone@x" : null,
    );
    const gone = conn(hub, "gone@x", ["chn_private"]);
    const kept = conn(hub, "kept@x", ["chn_private"]);

    hub.publishToChannelsAndActors({ channelIds: ["chn_private"], actors: [] }, event);

    expect(updates(gone)).toBe(0);
    expect(gone.frames.map((f) => f.type)).toEqual(["unsubscribed"]);
    expect(updates(kept)).toBe(1);
  });
});
