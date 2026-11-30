/**
 * The shared §7.2 opaque cursor (`provider/cursor.ts`): a round trip returns
 * the position, and anything a client could forge — not base64url JSON, or a
 * position of the wrong shape — decodes to `null` (the listing then serves its
 * first page) instead of reaching a query. The invite (§5.6) and join-request
 * (§5.7) listings, which share the `(timestamp, id)` pager (`keyset-page.ts`),
 * are covered over HTTP here; the DM listings in `dm-cursors.test.ts` and the
 * member listing in `membership-listing.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { invites, joinRequests } from "../src/db/schema.ts";
import { decodeCursor, encodeCursor } from "../src/provider/cursor.ts";
import { inviteTokenDigest } from "../src/provider/invites.ts";
import {
  createGroup,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const Position = z.object({ createdAt: z.number().int(), id: z.string() });
const b64 = (json: string) => Buffer.from(json, "utf8").toString("base64url");

describe("opaque cursor codec (§7.2)", () => {
  test("round-trips a position as an unpadded base64url string", () => {
    const cursor = encodeCursor({ createdAt: 1_700_000_000_123, id: "rxn_é/+" });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor, Position)).toEqual({ createdAt: 1_700_000_000_123, id: "rxn_é/+" });
  });

  test.each([
    ["not base64url JSON", "!!!"],
    ["a JSON number", b64("5")],
    ["JSON null", b64("null")],
    ["a field of the wrong type", b64('{"createdAt":"x","id":"a"}')],
    ["a non-integer number", b64('{"createdAt":1.5,"id":"a"}')],
    ["a missing field", b64('{"createdAt":1}')],
  ])("a forged cursor (%s) decodes to null", (_label, cursor) => {
    expect(decodeCursor(cursor, Position)).toBeNull();
  });
});

describe("invite and join-request listings validate the cursor position (§5.6, §5.7)", () => {
  const freshApp = useMembershipApp("keyset-cursors");
  const BASE = Date.UTC(2026, 0, 1);

  /** A group with two invites and two pending requests, created at BASE and BASE + 1. */
  async function seeded(name: string) {
    const { app, db } = freshApp(name);
    const owner = await registerUserWithKey(app, "owner");
    const group = await createGroup(app, owner, {
      name: "Cursors",
      tier: "public",
      joinPolicy: "request",
    });
    for (const [at, n] of ["a", "b"].entries()) {
      db.drizzle
        .insert(invites)
        .values({
          id: `inv_${n}`,
          groupId: group.id,
          tokenDigest: inviteTokenDigest(`tok-${n}`),
          createdBy: owner.actor,
          createdAt: BASE + at,
        })
        .run();
      db.drizzle
        .insert(joinRequests)
        .values({
          id: `jrq_${n}`,
          groupId: group.id,
          user: `guy-${n}@providera.test`,
          state: "pending",
          requestedAt: BASE + at,
        })
        .run();
    }
    return { app, owner, group };
  }

  // Were a fractional `t` used, `backward` from 0.5 and `forward` from far in the
  // future would list nothing; the other shapes would not bind as a position.
  const forged: [string, "backward" | "forward", string][] = [
    ["not base64url JSON", "backward", "!!!"],
    ["JSON null", "backward", b64("null")],
    ["a non-integer t", "backward", b64('{"t":0.5,"id":"z"}')],
    ["a non-integer t, forward", "forward", b64(`{"t":${BASE + 1000.5},"id":"z"}`)],
    ["an infinite t", "forward", b64('{"t":1e999,"id":"z"}')],
    ["a string t", "backward", b64('{"t":"0","id":"z"}')],
    ["an object id", "backward", b64('{"t":0,"id":{}}')],
    ["a missing id", "backward", b64('{"t":0}')],
    ["another listing's position", "backward", encodeCursor({ joinedAt: 0, user: "z" })],
  ];

  test.each(["invites", "requests"])("%s: a forged cursor serves the first page", async (list) => {
    const { app, owner, group } = await seeded(`forged-${list}`);
    const prefix = list === "invites" ? "inv" : "jrq";
    for (const [label, direction, cursor] of forged) {
      const query = `direction=${direction}&cursor=${encodeURIComponent(cursor)}`;
      const path = `/api/groups/${group.id}/${list}?${query}`;
      const res = await signedRequest(app, owner, "GET", path);
      const body = (await res.json()) as { items?: { id: string }[] };
      const order = direction === "backward" ? ["b", "a"] : ["a", "b"];
      expect({ label, status: res.status, ids: body.items?.map((i) => i.id) }).toEqual({
        label,
        status: 200,
        ids: order.map((n) => `${prefix}_${n}`),
      });
    }
  });

  test.each(["invites", "requests"])("%s: a valid position still pages", async (list) => {
    const { app, owner, group } = await seeded(`valid-${list}`);
    const path = `/api/groups/${group.id}/${list}?limit=1`;
    const first = await signedRequest(app, owner, "GET", path);
    const page = (await first.json()) as { page: { nextCursor: string } };
    const res = await signedRequest(
      app,
      owner,
      "GET",
      `${path}&cursor=${encodeURIComponent(page.page.nextCursor)}`,
    );
    const body = (await res.json()) as { items: { id: string }[] };
    expect(body.items.map((i) => i.id)).toEqual([list === "invites" ? "inv_a" : "jrq_a"]);
  });
});
