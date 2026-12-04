/**
 * WebSocket resume tests (spec §7.1 Resuming after a disconnect): `since`
 * replay, truncation, and cursors on live timeline events.
 *
 * See `helpers/ws-harness.ts` for the real-socket harness.
 */
import { describe, expect, test } from "bun:test";
import { rfc3339Timestamp } from "@forumall/shared";

import { decodeMessageCursor } from "../src/provider/messages.ts";
import { at } from "./helpers/at.ts";

import {
  FAST_TIMINGS,
  type WsClient,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
  subscribe,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-ws-resume-");

/** The timeline position a cursor this provider issued marks. */
function positionOf(cursor: string): number {
  const seq = decodeMessageCursor(cursor);
  if (seq === null) throw new Error(`not a cursor of this provider: ${cursor}`);
  return seq;
}

describe("WS resume (§7.1 Resuming after a disconnect)", () => {
  /** Post a message over WS and return its canonical id + cursor. */
  async function postMessage(
    client: WsClient,
    groupId: string,
    channelId: string,
    text: string,
    id: string,
  ): Promise<{ messageId: string; cursor: string }> {
    client.send({
      id,
      type: "message.create",
      ts: rfc3339Timestamp(),
      data: { groupId, channelId, content: { mime: "text/plain", text } },
    });
    const evt = await client.next((f) => f.type === "message.created" && f.correlationId === id);
    const data = evt.data as { cursor: string; message: { id: string } };
    return { messageId: data.message.id, cursor: data.cursor };
  }

  test("subscribe with `since` replays post-cursor messages (ascending) before live events", async () => {
    const b = boot("resume-basic");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);

    // Poster connection (also subscribes so its creates persist + fan out).
    const poster = await connectAuthenticated(b, alice);
    poster.send({
      id: "p_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    await poster.ofType("subscribed");

    // Post N=5 messages; remember the cursor of message k=2 (1-indexed).
    const N = 5;
    const cursors: string[] = [];
    const ids: string[] = [];
    for (let i = 1; i <= N; i++) {
      const { messageId, cursor } = await postMessage(poster, groupId, channelId, `m${i}`, `p${i}`);
      cursors.push(cursor);
      ids.push(messageId);
    }
    const k = 2;
    const sinceCursor = cursors[k - 1] as string;

    // A fresh connection resumes from message k → expects replays for k+1..N.
    const resumer = await connectAuthenticated(b, alice);
    resumer.send({
      id: "r_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId], since: { [channelId]: sinceCursor } },
    });
    const ack = await resumer.ofType("subscribed");
    expect((ack.data as { channels: string[] }).channels).toEqual([channelId]);
    expect((ack.data as { truncated?: string[] }).truncated).toBeUndefined();

    // Replays arrive ascending for messages k+1..N, each a message.created with a cursor.
    for (let i = k + 1; i <= N; i++) {
      const evt = await resumer.ofType("message.created");
      const data = evt.data as {
        cursor: string;
        message: { id: string; content: { text: string } };
      };
      expect(data.message.id).toBe(at(ids, i - 1));
      expect(data.message.content.text).toBe(`m${i}`);
      expect(typeof data.cursor).toBe("string");
    }

    // A NEW live message now flows AFTER the replay, in order, no gap.
    const live = await postMessage(poster, groupId, channelId, "m6", "p6");
    const liveEvt = await resumer.ofType("message.created");
    expect((liveEvt.data as { message: { id: string } }).message.id).toBe(live.messageId);

    poster.close();
    resumer.close();
  });

  test("messages created after the cursor replay in their current state, then their edit and delete at positions of their own", async () => {
    const b = boot("resume-current-state");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);

    const poster = await connectAuthenticated(b, alice);
    poster.send({
      id: "p_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    await poster.ofType("subscribed");

    // Anchor message (cursor we resume from), then two post-cursor messages.
    const anchor = await postMessage(poster, groupId, channelId, "anchor", "p0");
    const toEdit = await postMessage(poster, groupId, channelId, "original", "p1");
    const toDelete = await postMessage(poster, groupId, channelId, "doomed", "p2");

    // Edit one and delete the other (via REST, after the cursor).
    const editRes = await signedReq(
      b,
      alice,
      "PATCH",
      `/api/groups/${groupId}/channels/${channelId}/messages/${toEdit.messageId}`,
      { content: { mime: "text/plain", text: "edited!" } },
    );
    expect(editRes.status).toBe(200);
    const delRes = await signedReq(
      b,
      alice,
      "DELETE",
      `/api/groups/${groupId}/channels/${channelId}/messages/${toDelete.messageId}`,
    );
    expect(delRes.status).toBe(204);

    // Resume from the anchor: replays reflect the CURRENT state (edited / tombstone).
    const resumer = await connectAuthenticated(b, alice);
    resumer.send({
      id: "r_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId], since: { [channelId]: anchor.cursor } },
    });
    await resumer.ofType("subscribed");

    // The replay, in position order (§7.1 *Positions*): both creates, each in
    // its current state (edited form; tombstone) at the message's own cursor,
    // then the edit and the delete, each at the later position it took.
    const timeline = (f: { type: string }) => f.type.startsWith("message.");
    const e1 = await resumer.next(timeline);
    expect(e1.type).toBe("message.created");
    const m1 = (e1.data as { message: { id: string; content: { text: string } } }).message;
    expect(m1.id).toBe(toEdit.messageId);
    expect(m1.content.text).toBe("edited!");
    expect((e1.data as { cursor: string }).cursor).toBe(toEdit.cursor);

    const e2 = await resumer.next(timeline);
    expect(e2.type).toBe("message.created");
    const m2 = (
      e2.data as {
        message: { id: string; deletedAt?: string; content: { text: string } };
      }
    ).message;
    expect(m2.id).toBe(toDelete.messageId);
    expect(typeof m2.deletedAt).toBe("string"); // tombstone
    expect(m2.content.text).toBe(""); // content cleared
    expect((e2.data as { cursor: string }).cursor).toBe(toDelete.cursor);

    const e3 = await resumer.next(timeline);
    expect(e3.type).toBe("message.updated");
    expect(e3.correlationId).toBe("r_sub");
    const e3Data = e3.data as {
      cursor: string;
      message: { id: string; content: { text: string } };
    };
    expect(e3Data.message.id).toBe(toEdit.messageId);
    expect(e3Data.message.content.text).toBe("edited!");
    expect(positionOf(e3Data.cursor)).toBeGreaterThan(positionOf(toDelete.cursor));

    const e4 = await resumer.next(timeline);
    expect(e4.type).toBe("message.deleted");
    expect(e4.correlationId).toBe("r_sub");
    const e4Data = e4.data as { cursor: string };
    expect(e4.data).toEqual({
      groupId,
      channelId,
      messageId: toDelete.messageId,
      cursor: e4Data.cursor,
      deletedAt: m2.deletedAt,
    });
    expect(positionOf(e4Data.cursor)).toBeGreaterThan(positionOf(e3Data.cursor));
    // Nothing else is replayed.
    expect(await resumer.none(timeline)).toBe(true);

    poster.close();
    resumer.close();
  });

  test("truncation: gap exceeding maxResumeReplay → channel listed in `truncated`, no replay", async () => {
    // Cap replay at 2 so a 3-message gap truncates.
    const b = boot("resume-truncate", FAST_TIMINGS, { MAX_RESUME_REPLAY: "2" });
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);

    const poster = await connectAuthenticated(b, alice);
    poster.send({
      id: "p_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    await poster.ofType("subscribed");

    // Anchor, then 3 post-cursor messages (> cap of 2).
    const anchor = await postMessage(poster, groupId, channelId, "anchor", "p0");
    for (let i = 1; i <= 3; i++) {
      await postMessage(poster, groupId, channelId, `m${i}`, `p${i}`);
    }

    const resumer = await connectAuthenticated(b, alice);
    resumer.send({
      id: "r_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId], since: { [channelId]: anchor.cursor } },
    });
    const ack = await resumer.ofType("subscribed");
    expect((ack.data as { channels: string[] }).channels).toEqual([channelId]);
    expect((ack.data as { truncated?: string[] }).truncated).toEqual([channelId]);

    // No replay events for the truncated channel: a live post is the first
    // message.created the resumer sees (proves nothing was replayed before it).
    const live = await postMessage(poster, groupId, channelId, "live", "pL");
    const liveEvt = await resumer.ofType("message.created");
    expect((liveEvt.data as { message: { id: string } }).message.id).toBe(live.messageId);

    poster.close();
    resumer.close();
  });

  test("truncation: a `since` cursor the provider cannot place → `truncated`, no replay (§7.1)", async () => {
    const b = boot("resume-unplaceable");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);
    const poster = await connectAuthenticated(b, alice);
    poster.send({
      id: "p_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    await poster.ofType("subscribed");
    await postMessage(poster, groupId, channelId, "before", "p0");

    // Not a cursor this provider issued: the gap is unknown, so it must not
    // pass for a complete (empty) replay.
    const resumer = await connectAuthenticated(b, alice);
    resumer.send({
      id: "r_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId], since: { [channelId]: "not-a-cursor" } },
    });
    const ack = await resumer.ofType("subscribed");
    expect(ack.data).toEqual({ channels: [channelId], truncated: [channelId] });

    const live = await postMessage(poster, groupId, channelId, "live", "pL");
    const liveEvt = await resumer.ofType("message.created");
    expect((liveEvt.data as { message: { id: string } }).message.id).toBe(live.messageId);

    poster.close();
    resumer.close();
  });

  test("live message.updated and message.deleted carry the cursor of a new position, past the message's own", async () => {
    const b = boot("resume-event-cursor");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);

    const a = await connectAuthenticated(b, alice);
    a.send({
      id: "a_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    await a.ofType("subscribed");

    const toEdit = await postMessage(a, groupId, channelId, "v1", "pe");
    const toDelete = await postMessage(a, groupId, channelId, "del", "pd");

    a.send({
      id: "cli_edit",
      type: "message.update",
      ts: rfc3339Timestamp(),
      data: {
        groupId,
        channelId,
        messageId: toEdit.messageId,
        content: { mime: "text/plain", text: "v2" },
      },
    });
    // Each change takes a new position of its own, after every event before it
    // (§7.1 *Positions*), never the position of the message it changes.
    const upd = await a.ofType("message.updated");
    const updCursor = (upd.data as { cursor: string }).cursor;
    expect(positionOf(updCursor)).toBeGreaterThan(positionOf(toDelete.cursor));

    a.send({
      id: "cli_del",
      type: "message.delete",
      ts: rfc3339Timestamp(),
      data: { groupId, channelId, messageId: toDelete.messageId },
    });
    const del = await a.ofType("message.deleted");
    expect(positionOf((del.data as { cursor: string }).cursor)).toBeGreaterThan(
      positionOf(updCursor),
    );

    a.close();
  });

  test("subscribe WITHOUT `since` → no replay (existing behavior intact)", async () => {
    const b = boot("resume-none");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);

    const poster = await connectAuthenticated(b, alice);
    poster.send({
      id: "p_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    await poster.ofType("subscribed");
    for (let i = 1; i <= 3; i++) {
      await postMessage(poster, groupId, channelId, `m${i}`, `p${i}`);
    }

    // No `since` → no historical replay; ack has no `truncated`.
    const resumer = await connectAuthenticated(b, alice);
    resumer.send({
      id: "r_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId] },
    });
    const ack = await resumer.ofType("subscribed");
    expect((ack.data as { truncated?: string[] }).truncated).toBeUndefined();

    // First message.created the resumer sees is a NEW live post, not a replay.
    const live = await postMessage(poster, groupId, channelId, "live", "pL");
    const liveEvt = await resumer.ofType("message.created");
    expect((liveEvt.data as { message: { id: string } }).message.id).toBe(live.messageId);

    poster.close();
    resumer.close();
  });
  /** Edit `messageId` over WS; return the `message.updated` cursor. */
  async function editMessage(
    client: WsClient,
    ids: { groupId: string; channelId: string },
    messageId: string,
    text: string,
    id: string,
  ): Promise<string> {
    client.send({
      id,
      type: "message.update",
      ts: rfc3339Timestamp(),
      data: { ...ids, messageId, content: { mime: "text/plain", text } },
    });
    const evt = await client.next((f) => f.type === "message.updated" && f.correlationId === id);
    return (evt.data as { cursor: string }).cursor;
  }

  /** Delete `messageId` over WS; return the `message.deleted` cursor. */
  async function deleteMessage(
    client: WsClient,
    ids: { groupId: string; channelId: string },
    messageId: string,
    id: string,
  ): Promise<string> {
    client.send({
      id,
      type: "message.delete",
      ts: rfc3339Timestamp(),
      data: { ...ids, messageId },
    });
    const evt = await client.next((f) => f.type === "message.deleted" && f.correlationId === id);
    return (evt.data as { cursor: string }).cursor;
  }

  /** Subscribe `channelId` from `since`; return the ack data. */
  async function resumeFrom(
    client: WsClient,
    channelId: string,
    since: string,
  ): Promise<{ channels: string[]; truncated?: string[] }> {
    client.send({
      id: "r_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channelId], since: { [channelId]: since } },
    });
    return (await client.ofType("subscribed")).data as { channels: string[]; truncated?: string[] };
  }

  test("an edit and a delete made after the cursor to messages created before it are replayed, in order, each past the cursor", async () => {
    const b = boot("resume-pre-cursor-changes");
    const alice = await registerUserWithKey(b, "alice");
    const ids = await makeGroupChannel(b, alice);
    const poster = await connectAuthenticated(b, alice);
    await subscribe(poster, ids.channelId, "p_sub");

    const older = await postMessage(poster, ids.groupId, ids.channelId, "older", "p1");
    const doomed = await postMessage(poster, ids.groupId, ids.channelId, "doomed", "p2");
    const anchor = await postMessage(poster, ids.groupId, ids.channelId, "anchor", "p3");
    const editCursor = await editMessage(poster, ids, older.messageId, "older, edited", "e1");
    const deleteCursor = await deleteMessage(poster, ids, doomed.messageId, "d1");

    const resumer = await connectAuthenticated(b, alice);
    expect(await resumeFrom(resumer, ids.channelId, anchor.cursor)).toEqual({
      channels: [ids.channelId],
    });
    const timeline = (f: { type: string }) => f.type.startsWith("message.");
    const updated = await resumer.next(timeline);
    expect(updated.type).toBe("message.updated");
    expect(updated.correlationId).toBe("r_sub");
    const updData = updated.data as {
      cursor: string;
      message: { id: string; content: { text: string }; editedAt?: string };
    };
    expect(updData.message.id).toBe(older.messageId);
    expect(updData.message.content.text).toBe("older, edited");
    expect(typeof updData.message.editedAt).toBe("string");
    expect(updData.cursor).toBe(editCursor);
    expect(positionOf(updData.cursor)).toBeGreaterThan(positionOf(anchor.cursor));

    const deleted = await resumer.next(timeline);
    expect(deleted.type).toBe("message.deleted");
    expect(deleted.data).toMatchObject({
      ...ids,
      messageId: doomed.messageId,
      cursor: deleteCursor,
    });
    expect(positionOf(deleteCursor)).toBeGreaterThan(positionOf(editCursor));
    expect(await resumer.none(timeline)).toBe(true);

    poster.close();
    resumer.close();
  });

  test("a cursor of an edit or delete event is placed: a resume from it replays only the events after it", async () => {
    const b = boot("resume-from-event-cursor");
    const alice = await registerUserWithKey(b, "alice");
    const ids = await makeGroupChannel(b, alice);
    const poster = await connectAuthenticated(b, alice);
    await subscribe(poster, ids.channelId, "p_sub");

    const first = await postMessage(poster, ids.groupId, ids.channelId, "first", "p1");
    const editCursor = await editMessage(poster, ids, first.messageId, "first, edited", "e1");
    const later = await postMessage(poster, ids.groupId, ids.channelId, "later", "p2");
    const deleteCursor = await deleteMessage(poster, ids, first.messageId, "d1");

    // From the edit: the later create, then the delete.
    const fromEdit = await connectAuthenticated(b, alice);
    expect(await resumeFrom(fromEdit, ids.channelId, editCursor)).toEqual({
      channels: [ids.channelId],
    });
    const timeline = (f: { type: string }) => f.type.startsWith("message.");
    const created = await fromEdit.next(timeline);
    expect(created.type).toBe("message.created");
    expect((created.data as { message: { id: string } }).message.id).toBe(later.messageId);
    const deleted = await fromEdit.next(timeline);
    expect(deleted.type).toBe("message.deleted");
    expect((deleted.data as { cursor: string }).cursor).toBe(deleteCursor);
    expect(await fromEdit.none(timeline)).toBe(true);

    // From the delete, the newest event: nothing to replay, and not truncated.
    const fromDelete = await connectAuthenticated(b, alice);
    expect(await resumeFrom(fromDelete, ids.channelId, deleteCursor)).toEqual({
      channels: [ids.channelId],
    });
    expect(await fromDelete.none(timeline)).toBe(true);

    poster.close();
    fromEdit.close();
    fromDelete.close();
  });

  test("the replay cap counts edits and deletes, not only messages", async () => {
    // Cap 2: two changes after the cursor replay; a third truncates.
    const b = boot("resume-cap-counts-events", FAST_TIMINGS, { MAX_RESUME_REPLAY: "2" });
    const alice = await registerUserWithKey(b, "alice");
    const ids = await makeGroupChannel(b, alice);
    const poster = await connectAuthenticated(b, alice);
    await subscribe(poster, ids.channelId, "p_sub");

    const target = await postMessage(poster, ids.groupId, ids.channelId, "v1", "p1");
    await editMessage(poster, ids, target.messageId, "v2", "e1");
    await editMessage(poster, ids, target.messageId, "v3", "e2");

    const timeline = (f: { type: string }) => f.type.startsWith("message.");
    const atCap = await connectAuthenticated(b, alice);
    expect(await resumeFrom(atCap, ids.channelId, target.cursor)).toEqual({
      channels: [ids.channelId],
    });
    for (let i = 0; i < 2; i++) {
      const evt = await atCap.next(timeline);
      expect(evt.type).toBe("message.updated");
      expect((evt.data as { message: { content: { text: string } } }).message.content.text).toBe(
        "v3",
      );
    }
    expect(await atCap.none(timeline)).toBe(true);

    await deleteMessage(poster, ids, target.messageId, "d1");
    const overCap = await connectAuthenticated(b, alice);
    expect(await resumeFrom(overCap, ids.channelId, target.cursor)).toEqual({
      channels: [ids.channelId],
      truncated: [ids.channelId],
    });
    expect(await overCap.none(timeline)).toBe(true);

    poster.close();
    atCap.close();
    overCap.close();
  });
});
