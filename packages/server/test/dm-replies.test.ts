/**
 * §7.4 "Replies" in DMs. Each DM lives only in its recipient's inbox, so a reply
 * and its parent are often held by different providers, and the parent is
 * (`reference.provider`, `reference.id`) (§7.2). The provider receiving a reply:
 *
 *  - rejects a `reference.type` other than `"reply"` with `400`, for a new
 *    message only: a retry of a stored one gets that message;
 *  - with `provider` absent or naming itself, checks that `reference.id` is a
 *    message of the same conversation it holds (either local inbox, a
 *    tombstone included) — `400` otherwise;
 *  - with another `provider`, checks that it is the home provider of one of
 *    the two participants (`400` otherwise), and not that the parent exists;
 *  - rejects a non-canonical `provider` (§2.2) with `400`.
 *
 * The reply listing `GET /api/dms/{dmId}/messages/{messageId}/replies` takes an
 * optional canonical `provider` (default and own authority: the queried
 * provider) and lists the replies it holds to (`provider`, `{messageId}`) — not
 * every reply whose `reference.id` is `{messageId}`. A non-canonical `provider`
 * is `400`; a non-participant gets `404` before that.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, MessagesPageSchema, deriveDmId } from "@forumall/shared";

import { type FedUser, connectTo, registerOn, signedTo } from "./helpers/federation-users.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-replies-"));
});

const open: Federation[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.stop();
  rmSync(tmp, { recursive: true, force: true });
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-replies-"));
});

function boot(): Federation {
  const fed = startFederation(tmp);
  open.push(fed);
  return fed;
}

type Reference = { type: string; id: string; provider?: string };

/** Deliver a DM from `from` to `to` on `to`'s home provider `p` (§7.4). */
function sendDm(
  p: Provider,
  from: FedUser,
  to: FedUser,
  clientMessageId: string,
  reference?: Reference,
): Promise<Response> {
  return signedTo(
    p,
    from,
    "POST",
    `/api/federation/dms/${deriveDmId(from.actor, to.actor)}/messages`,
    {
      clientMessageId,
      to: to.actor,
      content: { mime: "text/plain", text: clientMessageId },
      ...(reference !== undefined ? { reference } : {}),
    },
  );
}

/** Deliver a DM that must be accepted; returns the stored message. */
async function sent(
  p: Provider,
  from: FedUser,
  to: FedUser,
  clientMessageId: string,
  reference?: Reference,
): Promise<Message> {
  const res = await sendDm(p, from, to, clientMessageId, reference);
  expect(res.status).toBe(201);
  return (await res.json()) as Message;
}

/** Replace a stored DM's `reference`, as a row stored before creates checked it. */
function setReference(p: Provider, id: string, reference: Reference): void {
  p.db.sqlite
    .query("UPDATE dm_messages SET reference = ? WHERE id = ?")
    .run(JSON.stringify(reference), id);
}

/** Status and `errorCode` of a refused request. */
async function refusal(res: Response): Promise<{ status: number; errorCode: string }> {
  return { status: res.status, errorCode: ((await res.json()) as { errorCode: string }).errorCode };
}

const badRequest = { status: 400, errorCode: "bad_request" };
const federationDenied = { status: 403, errorCode: "federation_denied" };

/** The reply listing on `p` as `viewer`; `query` is appended verbatim. */
function listReplies(
  p: Provider,
  viewer: FedUser,
  dmId: string,
  messageId: string,
  query = "",
): Promise<Response> {
  return signedTo(p, viewer, "GET", `/api/dms/${dmId}/messages/${messageId}/replies${query}`);
}

async function replyIds(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  return MessagesPageSchema.parse(await res.json()).items.map((m) => m.id);
}

describe("DM reply checks at the receiving provider (§7.4)", () => {
  test("a parent this provider holds: either inbox of the conversation, a tombstone, or provider naming itself", async () => {
    const { a } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(a, "bob");

    const toBob = await sent(a, alice, bob, "to-bob"); // in bob's inbox
    const toAlice = await sent(a, bob, alice, "to-alice"); // in alice's inbox
    // alice replies to bob's message: the parent is in alice's own inbox here.
    const r1 = await sent(a, alice, bob, "r1", { type: "reply", id: toAlice.id });
    expect(r1.reference).toEqual({ type: "reply", id: toAlice.id });
    // ...and to her own message, held in bob's inbox, naming this provider.
    const r2 = await sent(a, alice, bob, "r2", { type: "reply", id: toBob.id, provider: a.domain });
    expect(r2.reference).toEqual({ type: "reply", id: toBob.id, provider: a.domain });

    // A tombstoned parent keeps its id, so a reply to it is accepted.
    const del = await signedTo(
      a,
      alice,
      "DELETE",
      `/api/dms/${deriveDmId(alice.actor, bob.actor)}/messages/${toBob.id}`,
    );
    expect(del.status).toBe(204);
    await sent(a, bob, alice, "r3", { type: "reply", id: toBob.id });
  });

  test("a parent the provider does not hold in this conversation is a 400, nothing stored", async () => {
    const { a } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(a, "bob");
    const carol = await registerOn(a, "carol");
    const dmId = deriveDmId(alice.actor, bob.actor);

    await sent(a, alice, bob, "first");
    const elsewhere = await sent(a, alice, carol, "other-conversation");

    expect(
      await refusal(await sendDm(a, alice, bob, "x1", { type: "reply", id: "msg_missing" })),
    ).toEqual(badRequest);
    // A message of another conversation is not a parent here.
    expect(
      await refusal(await sendDm(a, alice, bob, "x2", { type: "reply", id: elsewhere.id })),
    ).toEqual(badRequest);
    // Naming this provider is the same as absent: the parent is still checked.
    expect(
      await refusal(
        await sendDm(a, alice, bob, "x3", { type: "reply", id: "msg_missing", provider: a.domain }),
      ),
    ).toEqual(badRequest);

    const history = await signedTo(a, bob, "GET", `/api/dms/${dmId}/messages`);
    const stored = MessagesPageSchema.parse(await history.json()).items.map(
      (m) => m.clientMessageId,
    );
    expect(stored).toEqual(["first"]);
  });

  test("another provider must be a participant's home provider; it is not asked whether the parent exists", async () => {
    const { a, b } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(b, "bob");

    // alice replies to a message bob sent her, which her own provider a holds.
    const reply = await sent(b, alice, bob, "reply", {
      type: "reply",
      id: "msg_held_on_a",
      provider: a.domain,
    });
    expect(reply.reference).toEqual({ type: "reply", id: "msg_held_on_a", provider: a.domain });

    // Neither participant's home provider: refused.
    expect(
      await refusal(
        await sendDm(b, alice, bob, "x1", { type: "reply", id: "msg_1", provider: "c.test" }),
      ),
    ).toEqual(badRequest);
  });

  test("a non-canonical provider is a 400 (§2.2)", async () => {
    const { a, b } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(b, "bob");

    for (const provider of [
      `${a.domain}.`,
      `${a.domain}:443`,
      a.domain.toUpperCase(),
      "a.test/x",
    ]) {
      expect(
        await refusal(
          await sendDm(b, alice, bob, `x-${provider}`, { type: "reply", id: "msg_1", provider }),
        ),
      ).toEqual(badRequest);
    }
  });

  test("the checks apply to a new message only: a retry of a delivered one gets the stored message", async () => {
    const { a } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(a, "bob");

    const parent = await sent(a, alice, bob, "parent");
    const first = await sent(a, alice, bob, "reply", { type: "reply", id: parent.id });
    const retry = await sendDm(a, alice, bob, "reply", { type: "reply", id: "msg_missing" });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as Message).id).toBe(first.id);
  });

  test("a retry after the stored parent was removed still gets the stored message", async () => {
    const { a } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(a, "bob");

    const parent = await sent(a, alice, bob, "parent");
    const reference = { type: "reply", id: parent.id };
    const first = await sent(a, alice, bob, "reply", reference);
    a.db.sqlite.query("DELETE FROM dm_messages WHERE id = ?").run(parent.id);

    const retry = await sendDm(a, alice, bob, "reply", reference);
    expect(retry.status).toBe(200);
    expect((await retry.json()) as Message).toMatchObject({ id: first.id, reference });
    // A new reply to it is refused: the parent really is gone.
    expect(await refusal(await sendDm(a, alice, bob, "new", reference))).toEqual(badRequest);
  });
});

/** The sender's home is the receiving provider `b`, or another one. */
const CREATE_PATHS: [path: string, from: "a" | "b"][] = [
  ["local send", "b"],
  ["ingest from another provider", "a"],
];

/** An acceptable reply from alice (on `from`) to bob (on b), but for its type. */
async function replyCase(from: "a" | "b") {
  const fed = boot();
  const { b } = fed;
  const alice = await registerOn(fed[from], "alice");
  const bob = await registerOn(b, "bob");
  const parent = await sent(b, alice, bob, "parent");
  const history = async () => {
    const res = await signedTo(
      b,
      bob,
      "GET",
      `/api/dms/${deriveDmId(alice.actor, bob.actor)}/messages`,
    );
    return MessagesPageSchema.parse(await res.json()).items;
  };
  return { b, alice, bob, aliceHome: fed[from].domain, parent, history };
}

describe.each(CREATE_PATHS)("a DM reference whose type is not reply: %s (§7.4)", (_path, from) => {
  test("a new send is a 400, nothing stored", async () => {
    const { b, alice, bob, aliceHome, parent, history } = await replyCase(from);
    for (const type of ["message", "forward", "Reply"]) {
      for (const provider of [undefined, aliceHome]) {
        const reference = { type, id: parent.id, ...(provider ? { provider } : {}) };
        expect(await refusal(await sendDm(b, alice, bob, "new", reference))).toEqual(badRequest);
      }
    }
    expect((await history()).map((m) => m.id)).toEqual([parent.id]);

    // Only the type was wrong, and a refused send leaves its clientMessageId unused.
    await sent(b, alice, bob, "new", { type: "reply", id: parent.id });
  });

  test("a retry of a legacy message gets that message, read with its reference as stored", async () => {
    const { b, alice, bob, parent, history } = await replyCase(from);
    const legacy = await sent(b, alice, bob, "legacy");
    const reference = { type: "message", id: parent.id };
    setReference(b, legacy.id, reference);

    const retry = await sendDm(b, alice, bob, "legacy", reference);
    expect(retry.status).toBe(200);
    expect((await retry.json()) as Message).toMatchObject({ id: legacy.id, reference });

    const items = await history();
    expect(items.map((m) => m.id).sort()).toEqual([parent.id, legacy.id].sort());
    expect(items.find((m) => m.id === legacy.id)?.reference).toEqual(reference);
  });

  test("a malformed reference refuses a new send, not a retry", async () => {
    const { b, alice, bob, parent } = await replyCase(from);
    const first = await sent(b, alice, bob, "dup", { type: "reply", id: parent.id });
    const malformed = { type: "message", id: "msg/1" };
    const retry = await sendDm(b, alice, bob, "dup", malformed);
    expect(retry.status).toBe(200);
    expect((await retry.json()) as Message).toEqual(first);
    expect(await refusal(await sendDm(b, alice, bob, "new", malformed))).toEqual(badRequest);
  });
});

describe("DM reply listing with its provider parameter (§7.4)", () => {
  test("lists the replies held here to (provider, messageId), not every reply with that id", async () => {
    const { a, b } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // On b (bob's inbox): a message alice sent, then two replies from alice —
    // one to that message (held on b), one to a message of bob's that a holds,
    // given the same local id.
    const parentOnB = await sent(b, alice, bob, "parent");
    const toLocal = await sent(b, alice, bob, "to-local", { type: "reply", id: parentOnB.id });
    const toRemote = await sent(b, alice, bob, "to-remote", {
      type: "reply",
      id: parentOnB.id,
      provider: a.domain,
    });

    // A reply that names b, its own holder, is the same as one that names none.
    const toLocalNamed = await sent(b, alice, bob, "to-local-named", {
      type: "reply",
      id: parentOnB.id,
      provider: b.domain,
    });

    // No provider, or b's own authority: the parent b holds (newest reply first).
    const local = [toLocalNamed.id, toLocal.id];
    expect(await replyIds(await listReplies(b, bob, dmId, parentOnB.id))).toEqual(local);
    expect(
      await replyIds(await listReplies(b, bob, dmId, parentOnB.id, `?provider=${b.domain}`)),
    ).toEqual(local);
    // provider=a: the parent a holds under that id — for either participant.
    for (const viewer of [bob, alice]) {
      expect(
        await replyIds(await listReplies(b, viewer, dmId, parentOnB.id, `?provider=${a.domain}`)),
      ).toEqual([toRemote.id]);
    }
  });

  test("only references of type reply are listed", async () => {
    const { a, b } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    const parent = await sent(b, alice, bob, "parent");
    for (const provider of [b.domain, a.domain]) {
      const link = { id: parent.id, provider };
      const reply = await sent(b, alice, bob, `r-${provider}`, { type: "reply", ...link });
      // Not a reply, though it refers to the same message (a legacy row: such a
      // send is refused now).
      const other = await sent(b, alice, bob, `f-${provider}`);
      setReference(b, other.id, { type: "forward", ...link });
      expect(
        await replyIds(await listReplies(b, bob, dmId, parent.id, `?provider=${provider}`)),
      ).toEqual([reply.id]);
    }
  });

  test("cursor paging stays within one (provider, id), others interleaved", async () => {
    const { a, b } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    const parent = await sent(b, alice, bob, "parent");
    const other = await sent(b, alice, bob, "other");

    const local: string[] = [];
    const remote: string[] = [];
    for (let i = 0; i < 5; i++) {
      const reply = (name: string, id: string, provider?: string) =>
        sent(b, alice, bob, `${name}-${i}`, {
          type: "reply",
          id,
          ...(provider !== undefined ? { provider } : {}),
        });
      local.push((await reply("local", parent.id, i % 2 === 0 ? undefined : b.domain)).id);
      await reply("other-local", other.id);
      remote.push((await reply("remote", parent.id, a.domain)).id);
      await reply("other-remote", other.id, a.domain);
    }

    const pagesOf = async (provider: string, direction: string): Promise<string[][]> => {
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const query = new URLSearchParams({ provider, direction, limit: "2" });
        if (cursor !== undefined) query.set("cursor", cursor);
        const res = await listReplies(b, bob, dmId, parent.id, `?${query}`);
        expect(res.status).toBe(200);
        const page = MessagesPageSchema.parse(await res.json());
        pages.push(page.items.map((m) => m.id));
        cursor = page.page.nextCursor;
      } while (cursor !== undefined && pages.length < 10);
      return pages;
    };
    for (const [provider, ids] of [
      [b.domain, local],
      [a.domain, remote],
    ] as const) {
      for (const direction of ["forward", "backward"]) {
        const all = direction === "forward" ? ids : ids.toReversed();
        expect(await pagesOf(provider, direction)).toEqual([
          all.slice(0, 2),
          all.slice(2, 4),
          all.slice(4),
        ]);
      }
    }
  });

  test("a non-canonical provider is a 400; a non-participant is a 404 first", async () => {
    const { a } = boot();
    const alice = await registerOn(a, "alice");
    const bob = await registerOn(a, "bob");
    const carol = await registerOn(a, "carol");
    const dmId = deriveDmId(alice.actor, bob.actor);
    const parent = await sent(a, alice, bob, "parent");

    for (const provider of [`${a.domain}.`, "B.TEST", "", "x@b.test"]) {
      const query = `?provider=${encodeURIComponent(provider)}`;
      expect(await refusal(await listReplies(a, bob, dmId, parent.id, query))).toEqual(badRequest);
    }
    const stranger = await listReplies(
      a,
      carol,
      dmId,
      parent.id,
      `?provider=${encodeURIComponent("B.TEST")}`,
    );
    expect(stranger.status).toBe(404);
  });
});

describe("a conversation pointer's lastMessage.reference (§7.4)", () => {
  /** alice on a; `put` records a pointer to her message, held by bob's provider b. */
  async function pointer(fed: Federation) {
    const alice = await registerOn(fed.a, "alice");
    const put = (
      reference: unknown,
      counterparty = `bob@${fed.b.domain}`,
      author: string = alice.actor,
    ) =>
      signedTo(fed.a, alice, "PUT", `/api/me/dms/${deriveDmId(alice.actor, counterparty)}`, {
        with: counterparty,
        lastMessage: {
          id: "msg_1",
          author,
          type: "message",
          content: { mime: "text/plain", text: "hi" },
          attachments: [],
          createdAt: "2026-01-05T18:42:00Z",
          metadata: [],
          reference,
        },
      });
    return { alice, put };
  }
  const reply = { type: "reply", id: "msg_0" };

  test("any canonical provider is stored and served as given, this provider's own included", async () => {
    const fed = boot();
    const { alice, put } = await pointer(fed);
    const ws = await connectTo(fed.a, alice);
    // The message is held on b: naming a says a holds the parent, an absent
    // provider says b does, so neither may be served as the other.
    for (const reference of [
      { ...reply, provider: fed.a.domain },
      { ...reply, provider: fed.b.domain },
      { ...reply, provider: "c.test:8443" },
      reply,
    ]) {
      const res = await put(reference);
      expect(res.status).toBe(200);
      const answer = (await res.json()) as { lastMessage: Message };
      const list = await signedTo(fed.a, alice, "GET", "/api/me/dms");
      const { items } = (await list.json()) as { items: { lastMessage: Message }[] };
      const event = (await ws.ofType("dm.conversation")).data as {
        conversation: { lastMessage: Message };
      };
      expect(answer.lastMessage.reference).toEqual(reference);
      expect(items.map((i) => i.lastMessage.reference)).toEqual([reference]);
      expect(event.conversation.lastMessage.reference).toEqual(reference);
    }
    ws.close();
  });

  test("a malformed reference or a non-canonical provider is a 400, nothing stored", async () => {
    const fed = boot();
    const { alice, put } = await pointer(fed);
    const providers = ["b.test.", "b.test:443", "B.TEST", "https://b.test", "", 7];
    for (const reference of [
      ...providers.map((provider) => ({ ...reply, provider })),
      { ...reply, id: "optimistic:cmsg_1" },
      { type: "reply" },
    ]) {
      expect(await refusal(await put(reference))).toEqual(badRequest);
    }
    const list = await signedTo(fed.a, alice, "GET", "/api/me/dms");
    expect(((await list.json()) as { items: unknown[] }).items).toEqual([]);
  });

  test("its 400 comes before the federation policy's 403", async () => {
    const fed = startFederation(tmp, { envA: { FEDERATION_DENY: "denied.test" } });
    open.push(fed);
    const { put } = await pointer(fed);
    const eve = "eve@denied.test";
    expect(await refusal(await put({ ...reply, provider: "b.test." }, eve))).toEqual(badRequest);
    expect(await refusal(await put(reply, eve))).toEqual(federationDenied);
  });

  test("the 400 for another author's message comes before the federation policy's 403", async () => {
    const fed = startFederation(tmp, { envA: { FEDERATION_DENY: "denied.test" } });
    open.push(fed);
    const { put } = await pointer(fed);
    const eve = "eve@denied.test";
    expect(await refusal(await put(reply, eve, eve))).toEqual(badRequest);
    expect(await refusal(await put(reply, eve))).toEqual(federationDenied);
  });
});
