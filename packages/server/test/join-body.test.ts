/**
 * The optional `POST /api/groups/{groupId}/join` body (spec §5.7,
 * `join-create-request.json`). An absent or zero-length body is fine. Any
 * other body must be JSON on every join — open, invite, existing member,
 * request — and a non-JSON body is `400` before any answer the join policy
 * gives. The schema (`message` an optional string; `null` refused) is checked
 * only for a non-member joining a `request`-policy group, including a repeat
 * while a request is pending; elsewhere the JSON body is ignored. A guest's
 * §4.8 refusal comes after the non-JSON `400` and before the schema check.
 * Shared setup is `helpers/membership-app.ts`.
 */
import { describe, expect, test } from "bun:test";
import { type Channel, type JoinRequest, type Member, sign } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { joinRequests, users } from "../src/db/schema.ts";
import {
  type App,
  DOMAIN,
  type Signer,
  createGroup,
  createInviteToken,
  expectForbidden,
  provisionGuest,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("join-body");

/**
 * POST `/join` (or, with `channelId`, the channel alias) with `body` sent
 * byte-for-byte, signed over those bytes.
 */
function joinRaw(app: App, signer: Signer, groupId: string, body: string, channelId?: string) {
  const path =
    channelId === undefined
      ? `/api/groups/${groupId}/join`
      : `/api/groups/${groupId}/channels/${channelId}/join`;
  const { headers } = sign({
    actor: signer.actor,
    keyId: signer.keyId,
    privateKey: signer.privateKey,
    authority: DOMAIN,
    method: "POST",
    path,
    query: "",
    body,
  });
  return app.request(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
  });
}

async function setup(name: string, joinPolicy: "open" | "invite" | "request") {
  const { app, db } = freshApp(name);
  const owner = await registerUserWithKey(app, "owner");
  const joiner = await registerUserWithKey(app, "joiner");
  const group = await createGroup(app, owner, { name: "G", tier: "public", joinPolicy });
  return { app, db, owner, joiner, group };
}

async function expectBadRequest(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(((await res.json()) as { errorCode: string }).errorCode).toBe("bad_request");
}

describe("join body: a non-JSON body is 400 on every join (§5.7)", () => {
  for (const policy of ["open", "invite", "request"] as const) {
    test(`${policy} group: body \`abc\` → 400 bad_request`, async () => {
      const { app, joiner, group } = await setup(`nonjson-${policy}`, policy);
      const res = await joinRaw(app, joiner, group.id, "abc");
      await expectBadRequest(res);
    });
  }

  test("an existing member sending `abc` → 400, not the idempotent 200", async () => {
    const { app, db, joiner, group } = await setup("nonjson-member", "open");
    seedMember(db, group.id, joiner.actor, "member");
    const res = await joinRaw(app, joiner, group.id, "abc");
    await expectBadRequest(res);
  });

  test("the channel join alias answers the same: `abc` → 400, `message: null` → 400", async () => {
    const { app, owner, joiner, group } = await setup("alias", "request");
    const created = await signedRequest(app, owner, "POST", `/api/groups/${group.id}/channels`, {
      name: "general",
      type: "text",
    });
    expect(created.status).toBe(201);
    const channelId = ((await created.json()) as { id: string }).id;

    await expectBadRequest(await joinRaw(app, joiner, group.id, "abc", channelId));
    await expectBadRequest(
      await joinRaw(app, joiner, group.id, JSON.stringify({ message: null }), channelId),
    );
    expect((await joinRaw(app, joiner, group.id, "", channelId)).status).toBe(202);
  });
});

describe("join body: the schema is checked only under the request policy (§5.7)", () => {
  test("request group: `message: null` → 400; a non-string message → 400", async () => {
    const { app, joiner, group } = await setup("req-null", "request");
    const nul = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: null,
    });
    await expectBadRequest(nul);
    const num = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: 5,
    });
    await expectBadRequest(num);
  });

  test("request group: absent body, zero-length body and `{}` → 202", async () => {
    for (const [i, send] of [
      (app: App, s: Signer, g: string) => signedRequest(app, s, "POST", `/api/groups/${g}/join`),
      (app: App, s: Signer, g: string) => joinRaw(app, s, g, ""),
      (app: App, s: Signer, g: string) =>
        signedRequest(app, s, "POST", `/api/groups/${g}/join`, {}),
    ].entries()) {
      const { app, joiner, group } = await setup(`req-empty-${i}`, "request");
      const res = await send(app, joiner, group.id);
      expect(res.status).toBe(202);
    }
  });

  test("request group: a string message is stored; a pending repeat is checked too", async () => {
    const { app, joiner, group } = await setup("req-message", "request");
    const res = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: "let me in",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as JoinRequest).message).toBe("let me in");

    const repeat = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: null,
    });
    await expectBadRequest(repeat);
  });

  test("open group: a JSON body is ignored (`message: null` still joins, 201)", async () => {
    const { app, joiner, group } = await setup("open-ignored", "open");
    const res = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: null,
    });
    expect(res.status).toBe(201);
  });

  test("invite group: a JSON body is ignored (`message: null` → the policy's 403)", async () => {
    const { app, joiner, group } = await setup("invite-ignored", "invite");
    const res = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: null,
    });
    expect(res.status).toBe(403);
  });

  test("existing member: a JSON body is ignored (`message: null` → 200)", async () => {
    const { app, db, joiner, group } = await setup("member-ignored", "request");
    seedMember(db, group.id, joiner.actor, "member");
    const res = await signedRequest(app, joiner, "POST", `/api/groups/${group.id}/join`, {
      message: null,
    });
    expect(res.status).toBe(200);
  });
});

/** A guest that has left its own `joinPolicy` group, and a second group like it. */
async function departedGuest(name: string, joinPolicy: "open" | "invite" | "request") {
  const { app, db } = freshApp(name);
  const owner = await registerUserWithKey(app, "owner");
  const group = async (groupName: string) => {
    const fields = { name: groupName, tier: "public", joinPolicy };
    const { id } = await createGroup(app, owner, fields);
    const path = `/api/groups/${id}/channels`;
    const created = await signedRequest(app, owner, "POST", path, {
      name: "general",
      type: "text",
    });
    expect(created.status).toBe(201);
    return { id, channelId: ((await created.json()) as Channel).id };
  };
  const own = await group("Own");
  const other = await group("Other");
  const invite = await createInviteToken(app, owner, own.id, { grantsGuest: true });
  const guest = await provisionGuest(app, invite.token);
  const left = await signedRequest(app, guest, "POST", `/api/groups/${own.id}/leave`);
  expect(left.status).toBe(204);
  const expire = () =>
    db.drizzle
      .update(users)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(users.handle, guest.actor.slice(0, guest.actor.indexOf("@"))))
      .run();
  return { app, db, guest, own, other, expire };
}

const NULL_MESSAGE = JSON.stringify({ message: null });

for (const alias of [false, true]) {
  const route = alias ? "channel-join alias" : "/join";

  describe(`join body of a guest, ${route} (§4.8, §5.7)`, () => {
    for (const policy of ["open", "invite", "request"] as const) {
      test(`${policy}: \`abc\` → 400 before the guest's 403 (other group, or expired)`, async () => {
        const b = await departedGuest(`guest-nonjson-${policy}-${alias}`, policy);
        const join = (g: { id: string; channelId: string }, body: string) =>
          joinRaw(b.app, b.guest, g.id, body, alias ? g.channelId : undefined);
        expect((await join(b.other, "abc")).status).toBe(400);
        await expectForbidden(await join(b.other, ""));
        b.expire();
        expect((await join(b.own, "abc")).status).toBe(400);
        await expectForbidden(await join(b.own, ""));
        expect(b.db.drizzle.select().from(joinRequests).all()).toEqual([]);
      });
    }

    // Provisional: the spec does not order the guest's 403 against the schema 400.
    test("request: a refused guest's `message: null` → 403, not the schema's 400", async () => {
      const b = await departedGuest(`guest-schema-refused-${alias}`, "request");
      const join = (g: { id: string; channelId: string }) =>
        joinRaw(b.app, b.guest, g.id, NULL_MESSAGE, alias ? g.channelId : undefined);
      await expectForbidden(await join(b.other));
      b.expire();
      await expectForbidden(await join(b.own));
    });

    test("request: an admitted guest's `message: null` → 400; a valid body → 202", async () => {
      const b = await departedGuest(`guest-schema-${alias}`, "request");
      const join = (body: string) =>
        joinRaw(b.app, b.guest, b.own.id, body, alias ? b.own.channelId : undefined);
      expect((await join(NULL_MESSAGE)).status).toBe(400);
      const res = await join(JSON.stringify({ message: "back again" }));
      expect(res.status).toBe(202);
      expect(((await res.json()) as JoinRequest).message).toBe("back again");
    });

    test("open: a JSON body is ignored and the guest rejoins as `guest` (201)", async () => {
      const b = await departedGuest(`guest-open-${alias}`, "open");
      const channelId = alias ? b.own.channelId : undefined;
      const res = await joinRaw(b.app, b.guest, b.own.id, NULL_MESSAGE, channelId);
      expect(res.status).toBe(201);
      expect(((await res.json()) as Member).role).toBe("guest");
    });
  });
}
