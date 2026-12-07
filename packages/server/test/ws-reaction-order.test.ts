/**
 * Reaction events reach each connection in the order the changes took effect
 * (§7.1 *Repeated and reordered reaction events*, lost-conn/ofscp#63): a burst
 * of adds and removes of one key, sent without waiting, arrives at a watcher
 * (and at the requester) as the same alternation, and the last event names the
 * state the provider now holds, which the reactions listing confirms. The
 * requester's answers to a repeated add and to a remove that removed nothing go
 * to it alone, in the place where the provider found the state they report.
 */
import { describe, expect, test } from "bun:test";
import { type WsEnvelope, rfc3339Timestamp } from "@forumall/shared";

import {
  addMember,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  subscribe,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-ws-reaction-order-");

const isReaction = (f: WsEnvelope) => f.type === "reaction.added" || f.type === "reaction.removed";

describe("reaction event order (§7.1)", () => {
  test("a burst of add/remove on one key arrives in order, ending in the held state", async () => {
    const b = boot("burst");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const ids = await makeGroupChannel(b, alice);
    addMember(b, ids.groupId, bob, "member");
    const aliceConn = await connectAuthenticated(b, alice);
    const bobConn = await connectAuthenticated(b, bob);
    await subscribe(bobConn, ids.channelId);

    aliceConn.send({
      id: "c_create",
      type: "message.create",
      ts: rfc3339Timestamp(),
      data: { ...ids, content: { mime: "text/plain", text: "hi" } },
    });
    const created = await aliceConn.next((f) => f.correlationId === "c_create");
    const messageId = (created.data as { message: { id: string } }).message.id;

    // add, add (no-op), remove, remove (no-op), add, remove, add — back to back.
    const commands = [
      "reaction.add",
      "reaction.add",
      "reaction.remove",
      "reaction.remove",
      "reaction.add",
      "reaction.remove",
      "reaction.add",
    ];
    for (const [i, type] of commands.entries()) {
      aliceConn.send({
        id: `c_${i}`,
        type,
        ts: rfc3339Timestamp(),
        data: { ...ids, messageId, key: "heart" },
      });
    }
    // The requester gets every answer, no-ops included, each correlated, in order.
    const own: string[] = [];
    for (let i = 0; i < commands.length; i++) {
      const evt = await aliceConn.next(isReaction);
      own.push(`${evt.type}:${evt.correlationId}`);
    }
    expect(own).toEqual(
      commands.map(
        (t, i) => `${t === "reaction.add" ? "reaction.added" : "reaction.removed"}:c_${i}`,
      ),
    );
    // A watcher sees only the changes, in the order they took effect.
    const watched: string[] = [];
    for (let i = 0; i < 5; i++) watched.push((await bobConn.next(isReaction)).type);
    expect(watched).toEqual([
      "reaction.added",
      "reaction.removed",
      "reaction.added",
      "reaction.removed",
      "reaction.added",
    ]);
    expect(await bobConn.none(isReaction, 150)).toBe(true);

    const listing = await b.app.request(
      `/api/groups/${ids.groupId}/channels/${ids.channelId}/messages/${messageId}/reactions`,
    );
    expect(listing.status).toBe(200);
    const items = ((await listing.json()) as { items: { key: string; author: string }[] }).items;
    expect(items.map((r) => [r.key, r.author])).toEqual([["heart", alice.actor]]);
  });
});
