/**
 * The §7.1 order of checks and no-op rules of DM reactions, edits and deletes,
 * as §7.4 states them for a DM, on both routes that take them (`/api/dms` and
 * the §8.3 `/api/federation/dms`), for a local and a remote author:
 *
 *  - reactions: a repeated add returns the existing `Reaction` (`200`) and a
 *    remove that removes nothing is `204`, neither emitting `dm.reaction`; an
 *    add to a tombstone is `404`, a remove on one proceeds; the `key`'s `400` comes
 *    after every `404`, and a remove has no such rule;
 *  - edits and deletes: only the original author (`403` for the other
 *    participant, before a repeated delete's no-op); a body that is not a JSON
 *    object is `400` first; a `PATCH` of a tombstone is `404`, before the `403`;
 *    a repeated `DELETE` is `204` with no second `dm.message`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WsEnvelope, deriveDmId } from "@forumall/shared";
import {
  type FedUser,
  connectTo,
  registerOn,
  signedRawTo,
  signedTo,
} from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";
import type { WsClient } from "./helpers/ws-harness.ts";

let tmp: string;
let fed: Federation;
/** alice and bob are users of b; remote is a user of a. b holds what they send bob. */
let alice: FedUser;
let bob: FedUser;
let remote: FedUser;
/** bob's connection to b: every DM event of his inbox reaches it. */
let bobWs: WsClient;
let sends = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-no-ops-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.b, "alice");
  bob = await registerOn(fed.b, "bob");
  remote = await registerOn(fed.a, "remote");
  bobWs = await connectTo(fed.b, bob);
});
afterAll(() => {
  bobWs.close();
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

/** `author` sends bob a DM at b; returns its conversation and id. */
async function sendToBob(author: FedUser): Promise<{ dmId: string; id: string }> {
  const dmId = deriveDmId(author.actor, bob.actor);
  const body = {
    clientMessageId: `c${++sends}`,
    to: bob.actor,
    content: { mime: "text/plain", text: "hi" },
  };
  const res = await signedTo(fed.b, author, "POST", `/api/federation/dms/${dmId}/messages`, body);
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  await bobWs.next((f) => isEventFor("dm.message", id)(f));
  return { dmId, id };
}

function isEventFor(type: string, messageId: string): (f: WsEnvelope) => boolean {
  return (f) => {
    if (f.type !== type) return false;
    const data = f.data as { messageId?: string; message?: { id?: string } };
    return (data.messageId ?? data.message?.id) === messageId;
  };
}

const AUTHORS = [
  ["a local author", () => alice],
  ["a remote author", () => remote],
] as const;

const ROOTS = ["dms", "federation/dms"] as const;

describe.each([...ROOTS])("/api/%s", (root) => {
  const message = (m: { dmId: string; id: string }) => `/api/${root}/${m.dmId}/messages/${m.id}`;

  describe.each([...AUTHORS])("reactions on a message by %s", (_who, author) => {
    test("a repeated add and a remove that removes nothing emit no dm.reaction", async () => {
      const m = await sendToBob(author());
      const path = `${message(m)}/reactions/heart`;
      const reacted = isEventFor("dm.reaction", m.id);

      const first = await signedTo(fed.b, bob, "PUT", path, { unicode: "❤️" });
      expect(first.status).toBe(201);
      const reaction = await first.json();
      expect((await bobWs.next(reacted)).data).toMatchObject({ state: "added" });

      const again = await signedTo(fed.b, bob, "PUT", path, { unicode: "💔" });
      expect({ status: again.status, body: await again.json() }).toEqual({
        status: 200,
        body: reaction,
      });
      expect(await bobWs.noneSent(reacted)).toBe(true);

      expect((await signedTo(fed.b, bob, "DELETE", path)).status).toBe(204);
      expect((await bobWs.next(reacted)).data).toMatchObject({ state: "removed" });
      expect((await signedTo(fed.b, bob, "DELETE", path)).status).toBe(204);
      expect(await bobWs.noneSent(reacted)).toBe(true);
    });

    test("a tombstone: an add is 404, a remove proceeds", async () => {
      const m = await sendToBob(author());
      const path = `${message(m)}/reactions/heart`;
      const reacted = isEventFor("dm.reaction", m.id);
      expect((await signedTo(fed.b, bob, "PUT", path)).status).toBe(201);
      await bobWs.next(reacted);
      expect((await signedTo(fed.b, author(), "DELETE", message(m))).status).toBe(204);
      await bobWs.next(isEventFor("dm.message", m.id));

      const add = await signedTo(fed.b, bob, "PUT", `${message(m)}/reactions/star`);
      expect({ status: add.status, ...(await add.json()) }).toMatchObject({
        status: 404,
        errorCode: "not_found",
      });
      // The reaction held on the tombstone is removed, and that is a change.
      expect((await signedTo(fed.b, bob, "DELETE", path)).status).toBe(204);
      expect((await bobWs.next(reacted)).data).toMatchObject({ state: "removed" });
      expect((await signedTo(fed.b, bob, "DELETE", path)).status).toBe(204);
      expect(await bobWs.noneSent(reacted)).toBe(true);
    });

    test("an unusable key: 400 for an add only after the 404s; a remove removes nothing", async () => {
      const m = await sendToBob(author());
      const key = "k".repeat(65);
      const missing = `/api/${root}/${m.dmId}/messages/msg_none/reactions/${key}`;
      expect((await signedTo(fed.b, bob, "PUT", missing)).status).toBe(404);
      const add = await signedTo(fed.b, bob, "PUT", `${message(m)}/reactions/${key}`);
      expect({ status: add.status, ...(await add.json()) }).toMatchObject({
        status: 400,
        errorCode: "bad_request",
      });
      expect((await signedTo(fed.b, bob, "DELETE", `${message(m)}/reactions/${key}`)).status).toBe(
        204,
      );
      expect(await bobWs.noneSent(isEventFor("dm.reaction", m.id))).toBe(true);
    });
  });

  describe.each([...AUTHORS])("edits and deletes of a message by %s", (_who, author) => {
    test("only the author; a repeated delete is 204 with no second dm.message", async () => {
      const m = await sendToBob(author());
      const changed = isEventFor("dm.message", m.id);

      // The other participant, whose inbox holds it, may do neither.
      const edit = { content: { mime: "text/plain", text: "edited" } };
      expect((await signedTo(fed.b, bob, "PATCH", message(m), edit)).status).toBe(403);
      expect((await signedTo(fed.b, bob, "DELETE", message(m))).status).toBe(403);
      expect(await bobWs.noneSent(changed)).toBe(true);

      expect((await signedTo(fed.b, author(), "DELETE", message(m))).status).toBe(204);
      const tombstone = (await bobWs.next(changed)).data as {
        message: { id: string; deletedAt?: string };
      };
      expect(tombstone.message.id).toBe(m.id);
      const deletedAt = tombstone.message.deletedAt;
      expect(typeof deletedAt).toBe("string");

      // Repeated: succeeds, changes nothing, emits nothing; still 403 for bob.
      expect((await signedTo(fed.b, author(), "DELETE", message(m))).status).toBe(204);
      expect((await signedTo(fed.b, bob, "DELETE", message(m))).status).toBe(403);
      expect(await bobWs.noneSent(changed)).toBe(true);
      const history = await signedTo(fed.b, bob, "GET", `/api/dms/${m.dmId}/messages`);
      const items = ((await history.json()) as { items: { id: string; deletedAt?: string }[] })
        .items;
      expect(items.find((x) => x.id === m.id)?.deletedAt).toBe(deletedAt);
    });

    test("a PATCH of a tombstone is 404, before the 403", async () => {
      const m = await sendToBob(author());
      expect((await signedTo(fed.b, author(), "DELETE", message(m))).status).toBe(204);
      await bobWs.next(isEventFor("dm.message", m.id));

      const edit = { content: { mime: "text/plain", text: "back" } };
      for (const who of [author(), bob]) {
        const res = await signedTo(fed.b, who, "PATCH", message(m), edit);
        expect({ status: res.status, ...(await res.json()) }).toMatchObject({
          status: 404,
          errorCode: "not_found",
        });
      }
      expect(await bobWs.noneSent(isEventFor("dm.message", m.id))).toBe(true);
    });

    test("an edit whose body is not a JSON object is 400 first", async () => {
      const m = await sendToBob(author());
      const missing = `/api/${root}/${m.dmId}/messages/msg_none`;
      for (const [path, body] of [
        [missing, "[]"],
        [missing, "not json"],
        [message(m), "5"],
      ] as const) {
        const res = await signedRawTo(fed.b, bob, "PATCH", path, body);
        expect({ status: res.status, ...(await res.json()) }).toMatchObject({
          status: 400,
          errorCode: "bad_request",
        });
      }
    });
  });
});
