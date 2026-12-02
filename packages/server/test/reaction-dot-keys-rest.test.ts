/**
 * Reaction key `.` or `..` over REST (§7.1, §4.4.2 *Targets*): no request can
 * name one. A path segment `.` or `..`, however spelled (`%2e`, `%2E`, `.%2e`,
 * …), is resolved by the URL parser before routing, so `PUT …/reactions/%2e%2e`
 * is a request for `…/messages/{id}/`, not for a reaction. Each spelling is
 * written to a raw socket, on the group, DM and DM federation routes, with
 * `PUT` and `DELETE`:
 *
 * - signed over the target as sent or over its parsed form (§4.4.2: Forumall
 *   verifies and routes by the parsed form, `request-target.test.ts`), it
 *   reaches no handler: no route serves the parsed path, so the answer is the
 *   one for any path no route serves, before any signature check;
 * - no reaction is stored and no message is deleted.
 *
 * `reaction.add` refuses the keys over WebSocket (`reactions.test.ts`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, sign } from "@forumall/shared";

import {
  type Booted,
  DOMAIN,
  type Signer,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";
import { type RawResponse, raw } from "./helpers/raw-socket.ts";

/** `.` and `..`, as the URL parser takes them, in their spellings. */
const SINGLE = [".", "%2e", "%2E"];
const DOUBLE = ["..", "%2e%2e", "%2E%2E", "%2e%2E", ".%2e", "%2e.", ".%2E", "%2E."];

let tmp: string;
let p: Booted;
let alice: Signer;
let bob: Signer;
/** The message paths, each ending in the message id. */
let messagePaths: string[];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-reaction-dot-keys-"));
  p = boot(tmp, "dot-keys", { SERVE_STATIC: "false" });
  alice = await registerUserWithKey(p, "alice");
  bob = await registerUserWithKey(p, "bob");
  const { groupId, channelId } = await makeGroupChannel(p, alice);
  const channel = `/api/groups/${groupId}/channels/${channelId}/messages`;
  const posted = await signedReq(p, alice, "POST", channel, {
    type: "message",
    content: { mime: "text/plain", text: "hi" },
  });
  expect(posted.status).toBe(201);
  const messageId = ((await posted.json()) as { id: string }).id;

  // A DM from bob, held in alice's inbox: alice reacts to it as a participant.
  const dmId = deriveDmId(alice.actor, bob.actor);
  const dm = await signedReq(p, bob, "POST", `/api/federation/dms/${dmId}/messages`, {
    clientMessageId: "cli_1",
    content: { mime: "text/plain", text: "hi" },
  });
  expect(dm.status).toBe(201);
  const dmMessageId = ((await dm.json()) as { id: string }).id;
  messagePaths = [
    `${channel}/${messageId}`,
    `/api/dms/${dmId}/messages/${dmMessageId}`,
    `/api/federation/dms/${dmId}/messages/${dmMessageId}`,
  ];
});
afterAll(() => {
  p.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** `method target`, written as given, signed by alice over `path` (no query). */
function signed(method: string, target: string, path: string): Promise<RawResponse> {
  const { headers } = sign({ ...alice, authority: DOMAIN, method, path, query: "" });
  const lines = Object.entries(headers).map(([name, value]) => `\r\n${name}: ${value}`);
  return raw(p, `${method} ${target} HTTP/1.0\r\nHost: ${DOMAIN}${lines.join("")}`);
}

/** The problem a response carries. */
function problemOf({ text }: RawResponse): unknown {
  const body = text.slice(text.indexOf("\r\n\r\n"));
  return JSON.parse(Buffer.from(body, "latin1").toString("utf8"));
}

/** What the parser makes of `{message}/reactions/{key}`. */
function parsedOf(message: string, key: string): string {
  return DOUBLE.includes(key) ? `${message}/` : `${message}/reactions/`;
}

function counts() {
  const count = (table: string) =>
    (p.db.sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const live = (table: string) =>
    (
      p.db.sqlite.query(`SELECT COUNT(*) AS n FROM ${table} WHERE deleted_at IS NULL`).get() as {
        n: number;
      }
    ).n;
  return {
    reactions: count("reactions"),
    dmReactions: count("dm_reactions"),
    messages: live("messages"),
    dmMessages: live("dm_messages"),
  };
}

describe.each(["PUT", "DELETE"])("%s of a reaction key `.` or `..`", (method) => {
  let unrouted: unknown;
  beforeAll(async () => {
    const path = "/api/no-such-route/";
    unrouted = problemOf(await signed(method, path, path));
  });

  for (const key of [...SINGLE, ...DOUBLE]) {
    test(`is never a reaction: ${key}`, async () => {
      const before = counts();
      for (const message of messagePaths) {
        const target = `${message}/reactions/${key}`;
        const parsed = parsedOf(message, key);

        for (const signedPath of [target, parsed]) {
          const res = await signed(method, target, signedPath);
          expect(res.status).toBe(404);
          expect(problemOf(res)).toEqual(unrouted);
        }
      }
      expect(counts()).toEqual(before);
    });
  }

  test("the store holds the messages and none of their reactions", () => {
    expect(counts()).toEqual({ reactions: 0, dmReactions: 0, messages: 1, dmMessages: 1 });
  });
});
