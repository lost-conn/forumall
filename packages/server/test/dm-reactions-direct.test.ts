/**
 * DM reactions on the message's HOME provider, USER-signed (spec §8.3): the
 * cross-provider only-sent case. The reacting participant's own provider stores
 * nothing for the conversation and cannot learn the remote counterparty, so the
 * client addresses the provider that holds the message directly, on both the
 * `/api/federation/dms` and plain `/api/dms` surfaces, exactly as it does for
 * the DM send and for edit/delete. A user-signed ingest cannot act as someone
 * else.
 */
import { describe, expect, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";

import {
  connectAuthenticated,
  dmSuite,
  nextDmReaction,
  registerAt,
  signedReqAt,
} from "./helpers/dm-suite.ts";
import type { Federation } from "./helpers/two-provider.ts";

const { federate } = dmSuite();

describe("DM reactions — author-signed on the message's home provider (§8.3)", () => {
  function fedForReact(): Federation {
    const fed = federate("areact2.test", "breact2.test");
    return fed;
  }

  test("alice@a adds/removes a reaction on b with her OWN signature, having only sent", async () => {
    const fed = fedForReact();
    const alice = await registerAt(fed.a.base, "areact2.test", "alicereact2a");
    const bob = await registerAt(fed.b.base, "breact2.test", "bobreact2a");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice@a → bob@b (delivered straight to b, §8.3). No reply: alice has no
    // conversation row anywhere, so her home provider could not forward.
    const sent = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "fr1", content: { mime: "text/plain", text: "hi bob" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    const bobWs = await connectAuthenticated(
      `ws://localhost:${fed.b.server.port}/api/ws`,
      "breact2.test",
      bob,
    );

    // (1) The §8.3-named federation surface, USER-signed by the reacting author.
    const put = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "PUT",
      `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put.status).toBe(201);
    expect(((await put.json()) as { author: string }).author).toBe(alice.actor);
    const added = await nextDmReaction(bobWs, msgId);
    expect(added.state).toBe("added");
    expect(added.author).toBe(alice.actor);

    // (2) The plain DM surface on the SAME provider (what the web client uses
    // once it resolves the delivery client) resolves identically — 200 here
    // because the reaction already exists (a repeated add, which emits nothing).
    const put2 = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put2.status).toBe(200);
    expect(await bobWs.noneSent((f) => f.type === "dm.reaction")).toBe(true);

    // …and it is in bob's aggregate exactly once.
    const hist = await signedReqAt(
      fed.b.base,
      "breact2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = (
      (await hist.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    expect(items.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(1);

    // (3) Remove, user-signed, on the federation surface → 204 + fan-out.
    const del = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "DELETE",
      `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(del.status).toBe(204);
    const removed = await nextDmReaction(bobWs, msgId);
    expect(removed.state).toBe("removed");

    const hist2 = await signedReqAt(
      fed.b.base,
      "breact2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items2 = ((await hist2.json()) as { items: { id: string; reactions?: unknown[] }[] })
      .items;
    expect(items2.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(0);

    bobWs.close();
  });

  test("a user-signed reaction ingest may not act as someone else (the body actor is ignored)", async () => {
    const fed = fedForReact();
    const alice = await registerAt(fed.a.base, "areact2.test", "alicereact2b");
    const mallory = await registerAt(fed.a.base, "areact2.test", "malloryreact2b");
    const bob = await registerAt(fed.b.base, "breact2.test", "bobreact2b");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "mr1", content: { mime: "text/plain", text: "alice's words" } },
    );
    const msgId = ((await sent.json()) as { id: string }).id;

    // mallory signs for herself but names alice in the body: the body is not
    // trusted, so she is judged as mallory — no local user derives {dmId} with
    // her, so she is no participant → the unknown-dmId 404 (§7.4), and nothing is
    // stored under alice's name.
    const res = await signedReqAt(
      fed.b.base,
      "breact2.test",
      mallory,
      "PUT",
      `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`,
      { actor: alice.actor },
    );
    expect(res.status).toBe(404);

    const hist = await signedReqAt(
      fed.b.base,
      "breact2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = ((await hist.json()) as { items: { id: string; reactions?: unknown[] }[] }).items;
    expect(items.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(0);
  });
});
