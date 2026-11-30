/**
 * The DM listings' §7.2 cursors go through the shared codec
 * (`provider/cursor.ts`), so a forged cursor gets the same answer as on every
 * other listing: it decodes to "no cursor" and the first page is served. A
 * position of the right field names but the wrong type (a non-integer `seq`,
 * the same value `subscribe.since` rejects) never reaches the keyset query.
 * Covers DM history, DM replies and the `/api/me/dms` conversation list, plus
 * a real cursor round trip on the conversation list.
 */
import { describe, expect, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";

import { sendDm } from "./helpers/dm-harness.ts";
import { registerUserWithKey, signedReq, useWsBoot } from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-dm-cursors-");

/** A cursor carrying an arbitrary (forged) JSON position. */
const forged = (position: unknown) =>
  Buffer.from(JSON.stringify(position), "utf8").toString("base64url");

interface Page {
  items: { id: string }[];
  page?: { nextCursor?: string };
}

async function ids(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  return ((await res.json()) as Page).items.map((m) => m.id);
}

describe("DM listing cursors use the shared §7.2 codec", () => {
  test("DM history: a non-integer `seq` cursor serves the first page", async () => {
    const b = boot("dmcur-history");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    for (const [i, text] of ["one", "two", "three"].entries()) {
      expect((await sendDm(b, alice, dmId, text, `c${i}`)).status).toBe(201);
    }

    const path = `/api/dms/${dmId}/messages`;
    const firstPage = await ids(await signedReq(b, bob, "GET", path));
    expect(firstPage.length).toBe(3);
    // `seq < 0.5` would match nothing; the forged cursor must not reach the query.
    const withForged = await ids(
      await signedReq(b, bob, "GET", `${path}?cursor=${forged({ seq: 0.5 })}`),
    );
    expect(withForged).toEqual(firstPage);
  });

  test("DM replies: a non-integer `seq` cursor serves the first page", async () => {
    const b = boot("dmcur-replies");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    const parent = await sendDm(b, alice, dmId, "parent", "p1");
    const parentId = ((await parent.json()) as { id: string }).id;
    const reply = await signedReq(b, alice, "POST", `/api/federation/dms/${dmId}/messages`, {
      clientMessageId: "r1",
      content: { mime: "text/plain", text: "a reply" },
      reference: { type: "reply", id: parentId },
    });
    expect(reply.status).toBe(201);
    const replyId = ((await reply.json()) as { id: string }).id;

    const path = `/api/dms/${dmId}/messages/${parentId}/replies`;
    expect(await ids(await signedReq(b, bob, "GET", path))).toEqual([replyId]);
    // The route pages backward by default: `seq < 0.5` would match nothing.
    expect(
      await ids(await signedReq(b, bob, "GET", `${path}?cursor=${forged({ seq: 0.5 })}`)),
    ).toEqual([replyId]);
  });

  test("conversation list: a forged cursor serves the first page; a real one pages on", async () => {
    const b = boot("dmcur-convs");
    const bob = await registerUserWithKey(b, "bob");
    const alice = await registerUserWithKey(b, "alice");
    const carol = await registerUserWithKey(b, "carol");
    const withAlice = deriveDmId(alice.actor, bob.actor);
    const withCarol = deriveDmId(carol.actor, bob.actor);
    expect((await sendDm(b, alice, withAlice, "hi from alice", "a1")).status).toBe(201);
    expect((await sendDm(b, carol, withCarol, "hi from carol", "c1")).status).toBe(201);

    const firstPage = await ids(await signedReq(b, bob, "GET", "/api/me/dms"));
    expect(firstPage.sort()).toEqual([withAlice, withCarol].sort());
    for (const position of [
      { updatedAt: 0.5, dmId: "dm_zzz" },
      { updatedAt: "1", dmId: "dm_zzz" },
      { updatedAt: 1 },
    ]) {
      const res = await signedReq(b, bob, "GET", `/api/me/dms?cursor=${forged(position)}`);
      expect((await ids(res)).sort()).toEqual(firstPage.sort());
    }

    // A server-issued cursor still round-trips through the shared codec.
    const one = await signedReq(b, bob, "GET", "/api/me/dms?limit=1");
    expect(one.status).toBe(200);
    const onePage = (await one.json()) as Page;
    const next = onePage.page?.nextCursor;
    expect(next).toBeString();
    const rest = await ids(await signedReq(b, bob, "GET", `/api/me/dms?limit=1&cursor=${next}`));
    expect([...onePage.items.map((m) => m.id), ...rest].sort()).toEqual(firstPage.sort());
  });
});
