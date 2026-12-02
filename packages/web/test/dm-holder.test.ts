/**
 * Where a DM's edits, deletes and reactions go (§7.4, §8.3: straight to the
 * provider holding the message, user-signed), and what its answers do to the
 * retained copy and say to the user.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { remoteHolderOf, resolveDeliveryClient } from "../src/components/dms/dm-delivery.ts";
import {
  DM_UNCONFIRMED_NOTICE,
  DmUnconfirmedError,
  dmChangeNotice,
} from "../src/components/dms/dm-errors.ts";
import { deleteDm, editDm } from "../src/components/dms/dm-mutations.ts";
import { toggleDmReaction } from "../src/components/dms/dm-reactions.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import {
  addDmReactionAgg,
  clearDms,
  dmReactionsFor,
  dmThread,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { memBackend, reaction } from "./helpers/dm-fixtures.ts";

const DM = "dm_holder";
const me = "me@h.test";
const identity = { id: "m1", createdAt: "2026-06-05T00:00:00Z" };
const original = { mime: "text/plain", text: "original" };

type Answer = () => Promise<Response>;
const problem = (status: number, errorCode: string, retryAfter?: string): Answer => {
  const headers: Record<string, string> = { "content-type": "application/problem+json" };
  if (retryAfter !== undefined) headers["retry-after"] = retryAfter;
  const body = JSON.stringify({ errorCode, detail: "because" });
  return () => Promise.resolve(new Response(body, { status, headers }));
};

let sent: string[] = [];
const clientFor = (host: string, answer: Answer) =>
  new OfscpClient({
    baseUrl: `https://${host}`,
    fetch: ((url: string, init: RequestInit) => {
      sent.push(`${init.method} ${url}`);
      return answer();
    }) as unknown as typeof fetch,
  });

/** `m1` as one of my messages to bob@b.test, which his provider holds (§7.4). */
const SENT_M1 = { holder: "b.test", id: "m1" };

const seed = (author: string, holder: string) => {
  const sentStore = new DmSentStore(me, memBackend());
  const message = { ...identity, holder, author, content: original };
  upsertDmMessage(DM, { ...message, mine: author === me });
  if (author === me) sentStore.append(DM, { ...identity, author, content: original });
  return { sentStore, message };
};

beforeEach(() => {
  sent = [];
  clearDms();
});

const CHANGES = ["edit", "delete", "react", "unreact"] as const;

/** Make `change` to a message by `author`; the error it fails with, if any. */
async function run(
  change: (typeof CHANGES)[number],
  author: string,
  deliveryClient: OfscpClient | undefined,
  answer: Answer,
) {
  // Mine is held where it was delivered: bob's provider, or mine without a
  // delivery client (a local counterparty); a received one is held by mine.
  const holder = author === me && deliveryClient ? "b.test" : "h.test";
  const { sentStore, message } = seed(author, holder);
  if (change === "unreact") addDmReactionAgg(DM, holder, reaction({ author: me, key: "heart" }));
  const args = { client: clientFor("h.test", answer), deliveryClient, dmId: DM, me };
  const request =
    change === "edit"
      ? editDm({ ...args, message, text: "new", sentStore })
      : change === "delete"
        ? deleteDm({ ...args, message, sentStore })
        : toggleDmReaction({
            ...args,
            messageId: "m1",
            holder,
            messageAuthor: author,
            key: "heart",
            has: change === "unreact",
          });
  const error = await request.then(
    () => undefined,
    (e: unknown) => e,
  );
  return { error, sentStore };
}

const METHOD = { edit: "PATCH", delete: "DELETE", react: "PUT", unreact: "DELETE" };
const done: Answer = () => Promise.resolve(new Response(null, { status: 204 }));

describe.each([...CHANGES])("%s: the provider it is sent to", (change) => {
  const suffix = change.endsWith("react") ? "/reactions/heart" : "";
  const request = (base: string) => `${METHOD[change]} ${base}/${DM}/messages/m1${suffix}`;

  test("sent to a remote counterparty: their provider's delivery route", async () => {
    await run(change, me, clientFor("b.test", done), done);
    expect(sent).toEqual([request("https://b.test/api/federation/dms")]);
  });
  test("sent to a local counterparty: the home route", async () => {
    await run(change, me, undefined, done);
    expect(sent).toEqual([request("https://h.test/api/dms")]);
  });
  test("received: the home route, whoever wrote it", async () => {
    await run(change, "bob@b.test", clientFor("b.test", done), done);
    expect(sent).toEqual([request("https://h.test/api/dms")]);
  });
});

const REFUSALS: [string, Answer, string][] = [
  ["denies (403)", problem(403, "forbidden"), "b.test refused the"],
  ["has no such message (404)", problem(404, "not_found"), "b.test has no such message any more"],
  ["asks for a long wait (503)", problem(503, "service_unavailable", "240"), "about 4 minutes"],
  ["is unavailable (503)", problem(503, "service_unavailable"), "try again shortly"],
];
const UNKNOWN: [string, Answer][] = [
  ["is down", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["fails (500)", problem(500, "internal")],
  ["is behind a failing proxy (503)", () => Promise.resolve(new Response("", { status: 503 }))],
];

describe.each(REFUSALS)("the remote provider %s", (_name, answer, notice) => {
  test.each(["edit", "delete"] as const)(
    "a refused %s restores the retained copy",
    async (change) => {
      const { error, sentStore } = await run(change, me, clientFor("b.test", answer), done);
      expect(error).not.toBeInstanceOf(DmUnconfirmedError);
      expect(dmChangeNotice(error, change, "b.test")).toContain(notice);
      for (const copy of [sentStore.list(DM)[0], dmThread(DM)[0]]) {
        expect(copy?.content.text).toBe("original");
        expect(copy?.deletedAt).toBeUndefined();
      }
      expect(sent.length).toBe(1);
    },
  );
  test("a refused reaction is taken back", async () => {
    const { error } = await run("react", me, clientFor("b.test", answer), done);
    expect(dmChangeNotice(error, "reaction", "b.test")).toContain(notice);
    expect(dmReactionsFor(DM, SENT_M1)).toEqual([]);
  });
  test("a refused removal puts the reaction back", async () => {
    const { error } = await run("unreact", me, clientFor("b.test", answer), done);
    expect(error).not.toBeInstanceOf(DmUnconfirmedError);
    expect(dmChangeNotice(error, "reaction", "b.test")).toContain(notice);
    expect(dmReactionsFor(DM, SENT_M1).map((g) => g.authors)).toEqual([[me]]);
  });
});

describe.each(UNKNOWN)("the remote provider %s: the outcome is unknown", (_name, answer) => {
  test("an edit and a delete are kept, and said to be unconfirmed there", async () => {
    for (const change of ["edit", "delete"] as const) {
      clearDms();
      const { error, sentStore } = await run(change, me, clientFor("b.test", answer), done);
      const copy = sentStore.list(DM)[0];
      expect(change === "edit" ? copy?.content.text : copy?.deletedAt !== undefined).toBe(
        change === "edit" ? "new" : true,
      );
      expect(dmChangeNotice(error, change, "b.test")).toContain(`the ${change} with b.test`);
    }
  });
  test("a reaction is taken back as unconfirmed", async () => {
    const { error } = await run("react", me, clientFor("b.test", answer), done);
    expect(dmChangeNotice(error, "reaction", "b.test")).toContain("with b.test. Please try again");
    expect(dmReactionsFor(DM, SENT_M1)).toEqual([]);
  });
  test("a removal is taken back as unconfirmed", async () => {
    const { error } = await run("unreact", me, clientFor("b.test", answer), done);
    expect(error).toBeInstanceOf(DmUnconfirmedError);
    expect(dmReactionsFor(DM, SENT_M1).map((g) => g.authors)).toEqual([[me]]);
  });
});

test.each([...CHANGES])(
  "%s: a short Retry-After is waited out with a new attempt at the same provider",
  async (change) => {
    let attempts = 0;
    const sleeps: number[] = [];
    const client = new OfscpClient({
      baseUrl: "https://b.test",
      sleep: async (ms) => void sleeps.push(ms),
      fetch: (() =>
        ++attempts === 1
          ? problem(503, "service_unavailable", "3")()
          : done()) as unknown as typeof fetch,
    });
    const { error } = await run(change, me, client, done);
    expect({ error, attempts, sleeps }).toEqual({ error: undefined, attempts: 2, sleeps: [3000] });
  },
);

test("a delivery client that never resolves: rejected in time, unsent", async () => {
  const { sentStore, message } = seed(me, "b.test");
  const error = await editDm({
    client: clientFor("h.test", done),
    deliveryClient: new Promise<never>(() => {}),
    dmId: DM,
    message,
    me,
    text: "new",
    sentStore,
    timeoutMs: 20,
  }).catch((e: unknown) => e);
  expect(error).not.toBeInstanceOf(DmUnconfirmedError);
  expect(sentStore.list(DM)[0]?.content.text).toBe("original");
  expect(sent).toEqual([]);
});

test("received: an unresolvable delivery client does not matter", async () => {
  const { sentStore, message } = seed("bob@b.test", "h.test");
  const deliveryClient = Promise.reject(new Error("no key"));
  const client = clientFor("h.test", done);
  await deleteDm({ client, deliveryClient, dmId: DM, message, me, sentStore });
  expect(sent.length).toBe(1);
});

test("without a signing key, a remote counterparty has no fallback to the home provider", async () => {
  setSessionAuth({
    client: clientFor("h.test", done),
    stored: { actor: me, host: "h.test", keyId: "no-such-key", handle: "me", deviceName: "test" },
  });
  expect(await resolveDeliveryClient("bob@h.test")).toBeNull();
  await expect(resolveDeliveryClient("bob@b.test")).rejects.toThrow("signing key is missing");
  await expect(resolveDeliveryClient("bob")).rejects.toThrow("bob names no provider");
  clearSession();
  await expect(resolveDeliveryClient("bob@b.test")).rejects.toThrow("signed out");
});

test("the holder named is the counterparty's provider, for a message the user sent", () => {
  expect(remoteHolderOf({ author: me }, me, "bob@b.test")).toBe("b.test");
  expect(remoteHolderOf({ author: "bob@b.test" }, me, "bob@b.test")).toBeNull();
  expect(remoteHolderOf({ author: me }, me, "bob@h.test")).toBeNull();
  const unconfirmed = new DmUnconfirmedError(new TypeError("x"));
  expect(dmChangeNotice(unconfirmed, "edit", null)).toBe(DM_UNCONFIRMED_NOTICE);
});
