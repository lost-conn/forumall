/**
 * The stored positions of edits and deletes (§7.1 *Positions*, §7.4;
 * `db/tables/message-events.ts`, `provider/timeline-events.ts`):
 *
 *  - every create, edit and delete — channel and DM — takes the next position
 *    of one shared space, so none collides;
 *  - deleting a channel, a group or a dropped conversation removes the
 *    positions of its messages' changes with them;
 *  - a tombstone deleted before positions were stored (migration 0056) still
 *    replays its delete, right after its create, and the cap counts it.
 *
 * The replay and history behaviour they enable is in `ws-resume.test.ts`,
 * `dm-subscriptions.test.ts` and `cursor-interchange.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";

import { deleteChannel } from "../src/provider/channels.ts";
import { tombstoneDmMessage, updateDmMessageFields } from "../src/provider/dm-edits.ts";
import { deleteGroup } from "../src/provider/groups.ts";
import { dropGuestTargetConversation } from "../src/provider/merge-dms.ts";
import { tombstoneMessage, updateMessageFields } from "../src/provider/messages.ts";
import { mergeReplay, positioned } from "../src/provider/timeline-replay.ts";
import { type Booted, boot, registerUserWithKey } from "./helpers/provider-harness.ts";
import { dmTo, handleOf, post, seedGroupChannel } from "./helpers/read-markers-fixtures.ts";

let tmp: string;
const booted: Booted[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-message-events-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  for (const b of booted.splice(0)) b.server.stop(true);
});

function start(name: string): Booted {
  const b = boot(tmp, name);
  booted.push(b);
  return b;
}

const EDIT = { content: { mime: "text/plain", text: "edited" } } as const;

/** How many change positions are stored, channel and DM. */
function stored(b: Booted): { channel: number; dm: number } {
  const count = (table: string) =>
    (b.db.sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { channel: count("message_events"), dm: count("dm_message_events") };
}

describe("positions of edits and deletes", () => {
  test("creates, edits and deletes in channels and DMs take strictly increasing positions of one space", async () => {
    const b = start("me-space");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const { groupId, channelId } = seedGroupChannel(b, alice, [bob]);
    const dmId = deriveDmId(alice.actor, bob.actor);

    const m = post(b, groupId, channelId, alice, "m");
    const d = dmTo(b, dmId, bob, alice, "d");
    const seqs = [
      m.seq,
      d.seq,
      updateMessageFields(b.db, channelId, m.id, EDIT).seq,
      updateDmMessageFields(b.db, handleOf(bob), dmId, d.id, EDIT).seq,
      post(b, groupId, channelId, bob, "m2").seq,
      tombstoneDmMessage(b.db, handleOf(bob), dmId, d.id).seq,
      tombstoneMessage(b.db, channelId, m.id).seq,
      dmTo(b, dmId, alice, bob, "d2").seq,
    ];
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i] as number).toBeGreaterThan(seqs[i - 1] as number);
    }
    expect(stored(b)).toEqual({ channel: 2, dm: 2 });
  });

  test("deleting a channel or a group removes its messages' change positions", async () => {
    const b = start("me-channel-group");
    const alice = await registerUserWithKey(b, "alice");
    const one = seedGroupChannel(b, alice);
    const two = seedGroupChannel(b, alice);
    const a = post(b, one.groupId, one.channelId, alice, "a");
    const c = post(b, two.groupId, two.channelId, alice, "c");
    updateMessageFields(b.db, one.channelId, a.id, EDIT);
    tombstoneMessage(b.db, one.channelId, a.id);
    updateMessageFields(b.db, two.channelId, c.id, EDIT);
    expect(stored(b).channel).toBe(3);

    expect(deleteChannel(b.db, one.channelId)).toBe(true);
    expect(stored(b).channel).toBe(1);
    expect(deleteGroup(b.db, two.groupId)).toBe(true);
    expect(stored(b).channel).toBe(0);
  });

  test("dropping a conversation removes its messages' change positions, and only those", async () => {
    const b = start("me-dm-drop");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const cleo = await registerUserWithKey(b, "cleo");
    const dropped = deriveDmId(alice.actor, bob.actor);
    const kept = deriveDmId(alice.actor, cleo.actor);
    const x = dmTo(b, dropped, bob, alice, "x");
    const y = dmTo(b, kept, cleo, alice, "y");
    updateDmMessageFields(b.db, handleOf(bob), dropped, x.id, EDIT);
    tombstoneDmMessage(b.db, handleOf(bob), dropped, x.id);
    updateDmMessageFields(b.db, handleOf(cleo), kept, y.id, EDIT);
    expect(stored(b).dm).toBe(3);

    dropGuestTargetConversation(b.db, alice.actor, bob.actor);
    expect(stored(b).dm).toBe(1);
  });
});

describe("a replay merging creates and changes", () => {
  const msg = (id: string, deleted: boolean) => ({
    id,
    author: "a@x.test",
    type: "message" as const,
    content: { mime: "text/plain", text: "" },
    attachments: [],
    createdAt: "2026-12-03T00:00:00Z",
    ...(deleted ? { deletedAt: "2026-12-03T00:01:00Z" } : {}),
    metadata: [],
  });

  test("a tombstone with no stored delete position replays its delete right after its create", () => {
    const legacy = positioned(msg("m_legacy", true), 5);
    const later = positioned(msg("m_later", false), 7);
    const edit = { kind: "updated" as const, record: positioned(msg("m_old", false), 6) };
    const outcome = mergeReplay([legacy, later], [edit], 4);
    expect(outcome.truncated).toBe(false);
    if (outcome.truncated) return;
    expect(outcome.events.map((e) => [e.kind, e.record.message.id, e.record.seq])).toEqual([
      ["created", "m_legacy", 5],
      ["deleted", "m_legacy", 5],
      ["updated", "m_old", 6],
      ["created", "m_later", 7],
    ]);
    // Those four events are over a cap of three.
    expect(mergeReplay([legacy, later], [edit], 3)).toEqual({ truncated: true });
  });

  test("a tombstone whose delete has a position replays the delete there only", () => {
    const created = positioned(msg("m", true), 5);
    const deleted = { kind: "deleted" as const, record: positioned(msg("m", true), 9) };
    const outcome = mergeReplay([created], [deleted], 10);
    if (outcome.truncated) throw new Error("not truncated");
    expect(outcome.events.map((e) => [e.kind, e.record.seq])).toEqual([
      ["created", 5],
      ["deleted", 9],
    ]);
  });
});
