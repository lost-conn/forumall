/**
 * A DM send, retry, edit, delete or reaction belongs to the sign-in that made it
 * (`stores/sign-in-hold.ts`): nothing is sent for it after that ends, and what is
 * answered later is written to its own account's sent store only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DmUnconfirmedError } from "../src/components/dms/dm-errors.ts";
import { hasUnsettledDmMutation } from "../src/components/dms/dm-mutation-chain.ts";
import { deleteDm, editDm } from "../src/components/dms/dm-mutations.ts";
import { toggleDmReaction } from "../src/components/dms/dm-reactions.ts";
import { retrySendDm, sendDm } from "../src/components/dms/dm-send.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { optimisticId } from "../src/lib/optimistic-id.ts";
import {
  addDmOptimistic,
  addDmReactionAgg,
  clearDms,
  dmConversations,
  dmReactionsFor,
  dmThread,
  markDmFailed,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import { clearSession, endSessionWork, setSessionAuth } from "../src/stores/session.ts";
import { SignedOutError, holdSignIn } from "../src/stores/sign-in-hold.ts";
import { DM, memBackend, reaction } from "./helpers/dm-fixtures.ts";
import { heldClient } from "./helpers/dm-held.ts";

const ALICE = "alice@h.example";
const BOB = "bob@h.example";
const CREATED = "2026-11-27T10:00:00Z";
const message = (text: string, author = ALICE) => ({
  id: "m1",
  author,
  content: { mime: "text/plain", text },
  createdAt: CREATED,
});
/** Where these tests' messages are held: both participants are on one provider (§7.4). */
const HOST = "h.example";
const M1 = { holder: HOST, id: "m1" } as const;
/** `message` as the thread shows it. */
const shownMessage = (text: string, author = ALICE) => ({ ...message(text, author), holder: HOST });

/** Sign `actor` in with a client of its own, as the auth controller does. */
function signIn(actor: string): OfscpClient {
  const client = new OfscpClient({ baseUrl: "https://h.example", actor });
  const stored = { actor, host: "h.example", keyId: `key_${actor}`, handle: "x", deviceName: "d" };
  setSessionAuth({ client, stored });
  return client;
}

function logout(): void {
  endSessionWork();
  clearDms();
  clearSession();
}

/** Let pending promise callbacks (timers included) run. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** What a rejected promise rejected with, however late (never an unhandled rejection). */
const failure = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (err: unknown) => err,
  );

/** What `p` has rejected with by now; "pending" while it waits for an answer. */
const failureNow = (p: Promise<unknown>): Promise<unknown> =>
  Promise.race([failure(p), tick().then(() => "pending")]);

/** A client that answers every request `503` + `Retry-After`; a wait runs `onWait`. */
function warmingUp(onWait: () => void): { client: OfscpClient; requests: string[] } {
  const requests: string[] = [];
  const client = new OfscpClient({
    baseUrl: "https://h.example",
    fetch: ((_url: string, init: RequestInit) => {
      requests.push(String(init.method));
      return Promise.resolve(new Response("{}", { status: 503, headers: { "retry-after": "1" } }));
    }) as unknown as typeof fetch,
    sleep: async () => onWait(),
  });
  return { client, requests };
}

let aliceStore: DmSentStore;

beforeEach(() => {
  clearDms();
  aliceStore = new DmSentStore(ALICE, memBackend());
  signIn(ALICE);
});
afterEach(logout);

const sendArgs = (client: OfscpClient) => ({
  client,
  dmId: DM,
  me: ALICE,
  counterparty: BOB,
  text: "hello",
  sentStore: aliceStore,
});
const reactionArgs = (client: OfscpClient, has: boolean) => ({
  client,
  dmId: DM,
  messageId: "m1",
  holder: HOST,
  messageAuthor: ALICE,
  me: ALICE,
  key: "+1",
  has,
});

describe("holdSignIn", () => {
  test("is active until the logout begins, and owns the stores until it empties them", () => {
    const hold = holdSignIn();
    expect(() => hold.assertActive()).not.toThrow();
    expect(hold.signal?.aborted).toBe(false);
    endSessionWork();
    expect(() => hold.assertActive()).toThrow(SignedOutError);
    expect(hold.signal?.aborted).toBe(true);
    expect([hold.ownsStores(), hold.isCurrent()]).toEqual([true, true]);
    clearSession();
    expect([hold.ownsStores(), hold.isCurrent()]).toEqual([false, false]);
  });

  test("a later sign-in, the same account's included, does not revive it", () => {
    const hold = holdSignIn();
    logout();
    signIn(ALICE);
    expect(() => hold.assertActive()).toThrow(SignedOutError);
    expect(hold.isCurrent()).toBe(false);
    // The stores are the same account's again.
    expect(hold.ownsStores()).toBe(true);
    logout();
    signIn(BOB);
    expect(hold.ownsStores()).toBe(false);
  });

  test("taken with nobody signed in, it is nobody's once somebody is", () => {
    logout();
    const hold = holdSignIn();
    expect(hold.signal).toBeUndefined();
    expect(() => hold.assertActive()).not.toThrow();
    signIn(ALICE);
    expect(() => hold.assertActive()).toThrow(SignedOutError);
  });
});

describe("a send", () => {
  test("of an ended sign-in sends, shows and records nothing", async () => {
    const { client, requests } = heldClient();
    const hold = holdSignIn();
    logout();
    signIn(BOB);
    expect(await failureNow(sendDm({ ...sendArgs(client), signIn: hold }))).toBeInstanceOf(
      SignedOutError,
    );
    expect(requests).toEqual([]);
    expect(dmThread(DM)).toEqual([]);
    expect(aliceStore.counterpartyFor(DM)).toBeNull();
  });

  test("a retry of an ended sign-in leaves the failed echo and sends nothing", async () => {
    const { client, requests } = heldClient();
    addDmOptimistic(DM, {
      ...shownMessage("hello"),
      id: optimisticId("c1"),
      clientMessageId: "c1",
    });
    markDmFailed(DM, "c1");
    const hold = holdSignIn();
    endSessionWork();
    const retry = retrySendDm({ ...sendArgs(client), clientMessageId: "c1", signIn: hold });
    expect(await failureNow(retry)).toBeInstanceOf(SignedOutError);
    expect(requests).toEqual([]);
    expect(dmThread(DM).map((m) => [m.clientMessageId, m.failed])).toEqual([["c1", true]]);
  });

  test("answered after a switch, it reaches only its own account's sent store", async () => {
    const home = heldClient();
    const remote = heldClient();
    const done = sendDm({ ...sendArgs(home.client), deliveryClient: remote.client });
    await tick();
    logout();
    signIn(BOB);
    remote.requests[0]?.answer(201, message("hello"));
    await done;
    await tick();
    expect(dmThread(DM)).toEqual([]);
    expect(dmConversations()).toEqual([]);
    expect(aliceStore.list(DM).map((m) => m.content.text)).toEqual(["hello"]);
    expect(home.requests).toEqual([]);
  });

  test("answered while the logout is under way, it makes no further request", async () => {
    const home = heldClient();
    const remote = heldClient();
    const done = sendDm({ ...sendArgs(home.client), deliveryClient: remote.client });
    await tick();
    endSessionWork();
    remote.requests[0]?.answer(201, message("hello"));
    await done;
    await tick();
    expect(home.requests).toEqual([]);
    // The page is still alice's: her thread shows the message as sent.
    expect(dmThread(DM).map((m) => m.id)).toEqual(["m1"]);
  });

  test("answered while signed in, it is shown and its pointer recorded", async () => {
    const home = heldClient();
    const remote = heldClient();
    const done = sendDm({ ...sendArgs(home.client), deliveryClient: remote.client });
    await tick();
    remote.requests[0]?.answer(201, message("hello"));
    await done;
    expect(dmThread(DM).map((m) => m.id)).toEqual(["m1"]);
    expect(dmConversations().map((c) => c.counterparty)).toEqual([BOB]);
    expect(home.requests.map((r) => r.method)).toEqual(["PUT"]);
  });
});

describe("a Retry-After wait a logout overtakes ends without another attempt", () => {
  const started: [string, string, (client: OfscpClient) => Promise<unknown>][] = [
    ["send", "POST", (client) => sendDm(sendArgs(client))],
    ["edit", "PATCH", (client) => editDm({ ...edit(client), text: "new" })],
    ["delete", "DELETE", (client) => deleteDm(edit(client))],
    ["reaction", "PUT", (client) => toggleDmReaction(reactionArgs(client, false))],
    ["reaction removal", "DELETE", (client) => toggleDmReaction(reactionArgs(client, true))],
  ];
  const edit = (client: OfscpClient) => ({
    client,
    dmId: DM,
    message: shownMessage("old"),
    me: ALICE,
    sentStore: aliceStore,
  });
  for (const [name, method, start] of started) {
    test(name, async () => {
      const { client, requests } = warmingUp(logout);
      expect(await failure(start(client))).not.toBeNull();
      expect(requests).toEqual([method]);
    });
  }

  test("a send so ended is unconfirmed, not failed", async () => {
    const { client } = warmingUp(logout);
    expect(await failure(sendDm(sendArgs(client)))).toBeInstanceOf(DmUnconfirmedError);
  });
});

describe("edits and deletes", () => {
  const mutation = (client: OfscpClient) => ({
    client,
    dmId: DM,
    message: shownMessage("old"),
    me: ALICE,
    sentStore: aliceStore,
  });

  for (const [name, start] of [
    [
      "edit",
      (c: OfscpClient, d: Promise<null>) =>
        editDm({ ...mutation(c), text: "new", deliveryClient: d }),
    ],
    [
      "delete",
      (c: OfscpClient, d: Promise<null>) => deleteDm({ ...mutation(c), deliveryClient: d }),
    ],
  ] as const) {
    test(`${name}: waiting for its key at the logout, it is not sent and is undone`, async () => {
      const { client, requests } = heldClient();
      upsertDmMessage(DM, { ...shownMessage("old"), mine: true });
      aliceStore.append(DM, message("old"));
      let keyRead = (_: null): void => {};
      const done = start(
        client,
        new Promise<null>((resolve) => {
          keyRead = resolve;
        }),
      );
      logout();
      signIn(BOB);
      keyRead(null);
      expect(await failureNow(done)).toBeInstanceOf(SignedOutError);
      expect(requests).toEqual([]);
      const kept = aliceStore.list(DM)[0];
      expect([kept?.content.text, kept?.deletedAt]).toEqual(["old", undefined]);
    });
  }

  test("answered after a switch, an edit leaves the next account's copy of the message alone", async () => {
    const { client, requests } = heldClient();
    const done = editDm({ ...mutation(client), text: "new" });
    await tick();
    logout();
    signIn(BOB);
    upsertDmMessage(DM, shownMessage("as bob has it"));
    requests[0]?.answer(200, { ...message("new"), editedAt: "2026-11-27T10:05:00Z" });
    await done;
    expect(dmThread(DM).map((m) => m.content.text)).toEqual(["as bob has it"]);
    expect(aliceStore.list(DM).map((m) => m.content.text)).toEqual(["new"]);
  });

  test("the next account's own delete does not wait for the previous account's edit", async () => {
    const alices = heldClient();
    const bobs = heldClient();
    const edited = failure(editDm({ ...mutation(alices.client), text: "new" }));
    await tick();
    logout();
    signIn(BOB);
    expect(hasUnsettledDmMutation(DM, M1)).toBe(false);
    const sentStore = new DmSentStore(BOB, memBackend());
    const deleted = deleteDm({ ...mutation(bobs.client), me: BOB, sentStore });
    await tick();
    expect(bobs.requests.map((r) => r.method)).toEqual(["DELETE"]);
    alices.requests[0]?.answer(403);
    await edited;
    expect(hasUnsettledDmMutation(DM, M1)).toBe(true);
    bobs.requests[0]?.answer(204);
    await deleted;
    expect(hasUnsettledDmMutation(DM, M1)).toBe(false);
  });

  test("the same account signed in again still waits for its earlier edit", async () => {
    const first = heldClient();
    const second = heldClient();
    const edited = editDm({ ...mutation(first.client), text: "first" });
    await tick();
    logout();
    signIn(ALICE);
    const again = editDm({ ...mutation(second.client), text: "second" });
    await tick();
    expect(second.requests).toEqual([]);
    first.requests[0]?.answer(200, { ...message("first"), editedAt: "2026-11-27T10:05:00Z" });
    await edited;
    await tick();
    second.requests[0]?.answer(200, { ...message("second"), editedAt: "2026-11-27T10:05:01Z" });
    await again;
    expect(aliceStore.list(DM).map((m) => m.content.text)).toEqual(["second"]);
  });
});

describe("reactions", () => {
  test("of an ended sign-in are neither sent nor shown", async () => {
    const { client, requests } = heldClient();
    const hold = holdSignIn();
    logout();
    signIn(BOB);
    const toggled = toggleDmReaction({ ...reactionArgs(client, false), signIn: hold });
    expect(await failureNow(toggled)).toBeInstanceOf(SignedOutError);
    expect(requests).toEqual([]);
    expect(dmReactionsFor(DM, M1)).toEqual([]);
  });

  test("a removal refused after a switch puts nothing back in the next account's thread", async () => {
    const { client, requests } = heldClient();
    addDmReactionAgg(DM, HOST, reaction({ author: ALICE }));
    const toggled = failure(toggleDmReaction(reactionArgs(client, true)));
    await tick();
    logout();
    signIn(BOB);
    requests[0]?.answer(403);
    await toggled;
    expect(dmReactionsFor(DM, M1)).toEqual([]);
  });

  test("an add refused after a switch removes nothing from the next account's thread", async () => {
    const { client, requests } = heldClient();
    const toggled = failure(toggleDmReaction(reactionArgs(client, false)));
    await tick();
    logout();
    signIn(BOB);
    addDmReactionAgg(DM, HOST, reaction({ author: ALICE }));
    requests[0]?.answer(403);
    await toggled;
    expect(dmReactionsFor(DM, M1).map((g) => g.authors)).toEqual([[ALICE]]);
  });
});
