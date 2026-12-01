/**
 * `POST /api/me/notifications/{seen,read}` bodies (§10.1):
 *
 *  - an id that is not one of the caller's entries, `""` included, is ignored,
 *    so a list of only such ids marks nothing: it is never read as "all";
 *  - an omitted or empty `ids` marks all of the caller's entries;
 *  - any number of ids the body limit allows is accepted (a maximum is a MAY);
 *  - an `ids` that is present but not an array of strings is `400`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotificationsMarkResponseSchema, sign } from "@forumall/shared";

import { maxJsonBodyBytes } from "../src/http/body-limits.ts";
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

  test("100 ids, the fewest any maximum may allow, are all marked", async () => {
    await markAffected(which, {}); // a page of the feed would not show them all
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) ids.push(await mentionBob());
    const other = await mentionBob();
    expect(await markAffected(which, { ids })).toBe(100);
    expect(unmarked(which).map((n) => n.id)).toEqual([other]);
  }, 30_000);

  test("as many ids as the body limit allows, the first and last the caller's", async () => {
    const first = await mentionBob();
    const last = await mentionBob();
    const before = unmarked(which).length;
    const envelope = JSON.stringify({ ids: [first, last] }).length;
    const filler = Math.floor((maxJsonBodyBytes(b.config) - envelope) / '"",'.length);
    expect(filler).toBeGreaterThan(300_000);
    const ids = [first, ...new Array<string>(filler).fill(""), last];
    expect(await markAffected(which, { ids })).toBe(2);
    const left = unmarked(which);
    expect(left.length).toBe(before - 2);
    expect(left.map((n) => n.id)).not.toContain(first);
  }, 30_000);

  test("a body over the limit is 413, with many ids or one, and marks nothing", async () => {
    const id = await mentionBob();
    const before = unmarked(which).length;
    const limit = maxJsonBodyBytes(b.config);
    const ids = [id, ...new Array<string>(Math.floor(limit / '"",'.length)).fill("")];
    const json = JSON.stringify({ ids });
    expect(json.length).toBeGreaterThan(limit);
    const over = [json, JSON.stringify({ ids: [id] }).padEnd(limit + 1, " ")];
    for (const body of over) {
      const path = `/api/me/notifications/${which}`;
      const { headers } = sign({ ...bob, authority: b.config.domain, method: "POST", path, body });
      const res = await fetch(`${b.server.url.origin}${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
      });
      const { errorCode } = (await res.json()) as { errorCode: string };
      expect([res.status, errorCode]).toEqual([413, "payload_too_large"]);
    }
    expect(unmarked(which).length).toBe(before);
  });

  test("a repeated id counts once, and one that only resembles the caller's names nothing", async () => {
    const id = await mentionBob();
    const before = unmarked(which).length;
    const alike = [
      `${id}\u0000`,
      `\u0000${id}`,
      `${id} `,
      id.toUpperCase(),
      `"${id}"`,
      "%",
      "\ud800",
      `["${id}"]`,
    ];
    expect(await markAffected(which, { ids: alike })).toBe(0);
    expect(unmarked(which).length).toBe(before);
    expect(await markAffected(which, { ids: [...alike, id, id] })).toBe(1);
  });

  test("another user's ids are ignored in a long list", async () => {
    const id = await mentionBob();
    const before = unmarked(which).length;
    const ids = [...new Array<string>(40_000).fill("ntf_unknown"), id];
    const path = `/api/me/notifications/${which}`;
    const res = await signedReq(b, alice, "POST", path, { ids });
    expect(res.status).toBe(200);
    expect(NotificationsMarkResponseSchema.parse(await res.json()).affected).toBe(0);
    expect(unmarked(which).length).toBe(before);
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
