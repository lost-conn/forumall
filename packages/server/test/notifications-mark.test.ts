/**
 * `POST /api/me/notifications/{seen,read}` bodies (§10.1):
 *
 *  - an id that is not one of the caller's entries, `""` included, is ignored,
 *    so a list of only such ids marks nothing: it is never read as "all";
 *  - an omitted or empty `ids` marks all of the caller's entries;
 *  - an `ids` that is present but not an array of strings is `400`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotificationsMarkResponseSchema } from "@forumall/shared";

import { listNotifications } from "../src/provider/notifications-feed.ts";
import { at } from "./helpers/at.ts";
import {
  type Booted,
  type Signer,
  addMember,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const MARKS = ["seen", "read"] as const;
type Mark = (typeof MARKS)[number];

let tmp: string;
let b: Booted;
let alice: Signer;
let bob: Signer;
let messagesPath: string;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-notif-mark-"));
  b = boot(tmp, "mark");
  alice = await registerUserWithKey(b, "alice");
  bob = await registerUserWithKey(b, "bob");
  const { groupId, channelId } = await makeGroupChannel(b, alice);
  addMember(b, groupId, bob, "member");
  messagesPath = `/api/groups/${groupId}/channels/${channelId}/messages`;
});
afterAll(() => {
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** Alice mentions bob once more; returns the new entry's id. */
async function mentionBob(): Promise<string> {
  const res = await signedReq(b, alice, "POST", messagesPath, {
    type: "message",
    content: { mime: "text/plain", text: "hey @bob" },
  });
  expect(res.status).toBe(201);
  return at(listNotifications(b.db, "bob").items, 0).id;
}

const mark = (which: Mark, body: unknown) =>
  signedReq(b, bob, "POST", `/api/me/notifications/${which}`, body);

/** Marks with `body` and returns the number of entries it changed. */
async function markAffected(which: Mark, body: unknown): Promise<number> {
  const res = await mark(which, body);
  expect(res.status).toBe(200);
  return NotificationsMarkResponseSchema.parse(await res.json()).affected;
}

const stamp = (which: Mark) => (which === "seen" ? "seenAt" : "readAt");
const unmarked = (which: Mark) =>
  listNotifications(b.db, "bob").items.filter((n) => n[stamp(which)] === undefined);

describe.each([...MARKS])("POST /api/me/notifications/%s", (which) => {
  test('ids: [""] is accepted and marks nothing', async () => {
    await mentionBob();
    const before = unmarked(which).length;
    expect(before).toBeGreaterThan(0);
    expect(await markAffected(which, { ids: [""] })).toBe(0);
    expect(unmarked(which).length).toBe(before);
  });

  test("ids that are not the caller's are ignored beside one that is", async () => {
    const id = await mentionBob();
    const before = unmarked(which).length;
    expect(before).toBeGreaterThan(1);
    expect(await markAffected(which, { ids: ["", "ntf_unknown", id] })).toBe(1);
    expect(unmarked(which).map((n) => n.id)).not.toContain(id);
    expect(unmarked(which).length).toBe(before - 1);
  });

  test("ids that is not an array of strings is 400 and marks nothing", async () => {
    await mentionBob();
    const before = unmarked(which).length;
    for (const ids of [null, [5], "ntf_1"]) {
      const res = await mark(which, { ids });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { errorCode: string }).errorCode).toBe("bad_request");
    }
    expect(unmarked(which).length).toBe(before);
  });

  test("an empty ids, like an omitted one, marks all", async () => {
    for (const body of [{ ids: [] }, {}]) {
      await mentionBob();
      const before = unmarked(which).length;
      expect(before).toBeGreaterThan(0);
      expect(await markAffected(which, body)).toBe(before);
      expect(unmarked(which)).toEqual([]);
    }
  });
});
