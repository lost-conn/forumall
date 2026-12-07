/**
 * Edits and deletes of unknown outcome (`dm-mutations.ts`): one attempt of
 * unknown outcome makes the whole operation unknown, an unconfirmed delete can be
 * sent again (after a reload too), and a later edit says when an earlier one may
 * still replace it.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import {
  DM_UNCONFIRMED_NOTICE,
  DM_UNCONFIRMED_SEND_NOTICE,
  DmUnconfirmedError,
  dmChangeNotice,
} from "../src/components/dms/dm-errors.ts";
import {
  LATE_EDIT_MS,
  forgetLateEdit,
  mayBeReplacedLate,
  noteLateEdit,
  settleLateEdits,
} from "../src/components/dms/dm-late-edits.ts";
import { deleteDm, editDm } from "../src/components/dms/dm-mutations.ts";
import { sendDm } from "../src/components/dms/dm-send.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import {
  OfscpClient,
  OfscpHttpError,
  isDefinitiveRejection,
  wasNotApplied,
} from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import {
  clearDms,
  dmThread,
  markDmFailed,
  tombstoneDmMessage,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { DM, memBackend, sent } from "./helpers/dm-fixtures.ts";
import {
  CREATED,
  E1,
  type Held,
  ME,
  drain,
  heldClient,
  retained,
  shown as shownAt,
  stored,
  until,
} from "./helpers/dm-held.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

/**
 * The counterparty is on another provider, which holds the caller's messages
 * (§7.4): the thread keys them by it.
 */
const BOB = "bob@b.test";
const HOLDER = "b.test";
const SENT = { holder: HOLDER, id: "m1" } as const;
const shown = () => shownAt(SENT);
/** The counterparty's provider, holding none of the caller's messages yet. */
const NO_SENT_HISTORY = {
  counterpartyClient: async () =>
    new OfscpClient({
      baseUrl: `https://${HOLDER}`,
      fetch: (async () => Response.json({ items: [], page: {} })) as unknown as typeof fetch,
    }),
  onCounterpartyError: (err: unknown): never => {
    throw err;
  },
};

const proxy503 = () =>
  new Response("upstream reset", { status: 503, headers: { "retry-after": "1" } });
const problem = (status: number, errorCode: string, retryAfter?: string) =>
  new Response(JSON.stringify({ errorCode, detail: "because" }), {
    status,
    headers: {
      "content-type": "application/problem+json",
      ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
    },
  });

/** A client answering each attempt with the next response. */
function scripted(...answers: Response[]) {
  let attempts = 0;
  const client = new OfscpClient({
    baseUrl: "https://b.test",
    sleep: async () => {},
    fetch: (async () => answers[attempts++]) as unknown as typeof fetch,
  });
  return { client, attempts: () => attempts };
}

let backend: ReturnType<typeof memBackend>;
let sentStore: DmSentStore;
let tab: ReturnType<typeof stubTabStorage>;
const ACCOUNT = { actor: ME, host: "h.example", keyId: "k" };
/** Sign in as `account`, as the auth controller does. */
const signIn = (account = ACCOUNT) =>
  setSessionAuth({
    client: new OfscpClient({ baseUrl: "https://h" }),
    stored: { ...account, handle: "a", deviceName: "d" },
  });
afterEach(() => {
  clearSession();
  tab.restore();
  setSystemTime();
});
beforeEach(() => {
  tab = stubTabStorage();
  signIn();
  clearDms();
  backend = memBackend();
  sentStore = new DmSentStore(ME, backend);
  const message = { id: "m1", author: ME, content: { text: "original" }, createdAt: CREATED };
  upsertDmMessage(DM, { ...message, holder: HOLDER, mine: true, clientMessageId: "c1" });
  sentStore.append(DM, sent({ ...message, clientMessageId: "c1" }));
});

const args = (client: OfscpClient) => ({ client, dmId: DM, message: shown(), me: ME, sentStore });
const edit = (client: OfscpClient, text = "new") =>
  editDm({ ...args(client), text }).catch((e: unknown) => e);
const del = (client: OfscpClient) => deleteDm(args(client)).catch((e: unknown) => e);

describe("an attempt of unknown outcome makes the whole operation unknown", () => {
  const LATER: [string, () => Response][] = [
    ["503 service_unavailable", () => problem(503, "service_unavailable")],
    ["401", () => problem(401, "unauthorized")],
    ["403", () => problem(403, "forbidden")],
    ["404", () => problem(404, "not_found")],
  ];
  test.each(LATER)("a bare 503, then %s: the edit is kept", async (_name, later) => {
    const { client, attempts } = scripted(proxy503(), later());
    const err = await edit(client);
    expect(attempts()).toBe(2);
    expect(err).toBeInstanceOf(DmUnconfirmedError);
    expect(shown().content.text).toBe("new");
    expect(retained(sentStore).content.text).toBe("new");
  });

  test("unknown first, declined second, refused third: still unknown", async () => {
    const declined = () => problem(503, "service_unavailable", "1");
    const { client, attempts } = scripted(proxy503(), declined(), problem(403, "forbidden"));
    expect(await edit(client)).toBeInstanceOf(DmUnconfirmedError);
    expect(attempts()).toBe(3);
  });

  test.each(LATER)("declined, then %s: never applied, so it is rewound", async (_name, later) => {
    const { client, attempts } = scripted(problem(503, "service_unavailable", "1"), later());
    const err = await edit(client);
    expect(attempts()).toBe(2);
    expect(err).toBeInstanceOf(OfscpHttpError);
    expect(wasNotApplied(err)).toBe(true);
    expect(shown().content.text).toBe("original");
    expect(retained(sentStore).content.text).toBe("original");
  });

  test("a 503 retried to success is confirmed, whatever the first one was", async () => {
    const ok = new Response(JSON.stringify(stored("new", E1)), {
      headers: { "content-type": "application/json" },
    });
    const { client, attempts } = scripted(proxy503(), ok);
    expect(await edit(client)).toBeUndefined();
    expect(attempts()).toBe(2);
    expect(shown().editedAt).toBe(E1);
  });

  test("a send: the echo stays pending, not failed", async () => {
    const { client } = scripted(proxy503(), problem(403, "forbidden"));
    const err = await sendDm({
      client,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      text: "hi",
      sentStore,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DmUnconfirmedError);
    expect(isDefinitiveRejection((err as Error).cause)).toBe(false);
    const echo = dmThread(DM).find((m) => m.content.text === "hi");
    expect(echo?.failed).toBeFalsy();
    markDmFailed(DM, echo?.clientMessageId ?? "");
  });
});

/**
 * Show the conversation as a reload does: an empty thread, filled from `store`
 * and from the caller's messages the counterparty's provider holds, `sent`
 * (§7.4: the caller's own provider holds none of them).
 */
async function reload(store: DmSentStore, sent: unknown[] = []) {
  clearDms();
  const ws = {
    on: () => () => {},
    subscribe() {},
    onResume: () => () => undefined,
    unsubscribe() {},
    // One connection, taking the conversation's events (`ReactionTracker`).
    connection: 1,
    state: "connected",
    onState: () => () => undefined,
    async whenSubscribed() {},
    send() {},
  } as unknown as OfscpWsClient;
  const page = (items: unknown[]) => Response.json({ items, page: {} });
  let read = false;
  const theirs = new OfscpClient({
    baseUrl: `https://${HOLDER}`,
    fetch: (async (url: string) => {
      read = true;
      return page(new URL(url).pathname === `/api/dms/${DM}/messages` ? sent : []);
    }) as unknown as typeof fetch,
  });
  const handle = await openConversation({
    client: new OfscpClient({
      baseUrl: "https://h.example",
      fetch: (async () => page([])) as unknown as typeof fetch,
    }),
    ws,
    dmId: DM,
    me: ME,
    counterparty: BOB,
    sentStore: store,
    counterpartyClient: async () => theirs,
    onCounterpartyError: (err: unknown): never => {
      throw err;
    },
  });
  // The sent history is read once the conversation shows.
  await until(() => read);
  await drain();
  return handle;
}

const gone = () => new Response(null, { status: 204 });

describe("an unconfirmed delete", () => {
  test("is marked in both copies, survives a reload and is confirmed by a repeat", async () => {
    expect(await del(scripted(new Response("", { status: 502 })).client)).toBeInstanceOf(
      DmUnconfirmedError,
    );
    for (const copy of [shown(), retained(sentStore)]) {
      expect(copy).toMatchObject({ unconfirmedDelete: true, clientMessageId: "c1" });
      expect(copy.deletedAt).toBeString();
      expect(copy.content.text).toBe("");
    }
    sentStore = new DmSentStore(ME, backend);
    await reload(sentStore);
    expect(shown()).toMatchObject({ unconfirmedDelete: true, mine: true });

    const { client, attempts } = scripted(gone());
    const repeated = del(client);
    // The repeat is under way: not offered again meanwhile, but still retained.
    expect(shown().unconfirmedDelete).toBeUndefined();
    expect(retained(sentStore).unconfirmedDelete).toBe(true);
    expect(await repeated).toBeUndefined();
    expect(attempts()).toBe(1);
    for (const copy of [shown(), retained(sentStore)]) {
      expect(copy.deletedAt).toBeString();
      expect(copy.unconfirmedDelete).toBeUndefined();
    }
    await reload(sentStore);
    expect(shown().unconfirmedDelete).toBeUndefined();
  });

  test("a confirmed delete is not marked; a reload while it is out is", async () => {
    const { client, requests } = heldClient();
    const pending = del(client);
    await until(() => requests.length === 1);
    expect(new DmSentStore(ME, backend).list(DM)[0]?.unconfirmedDelete).toBe(true);
    requests[0]?.answer(204);
    expect(await pending).toBeUndefined();
    expect(shown().unconfirmedDelete).toBeUndefined();
    expect(retained(sentStore).unconfirmedDelete).toBeUndefined();
  });

  test("is another account's to see nothing of", async () => {
    await del(scripted(new Response("", { status: 502 })).client);
    expect(new DmSentStore("other@h.example", backend).list(DM)).toEqual([]);
  });

  const unconfirm = () => del(scripted(new Response("", { status: 502 })).client);
  test.each([
    ["403", () => problem(403, "forbidden")],
    ["declined", () => problem(503, "service_unavailable")],
    ["a proxy's 404", () => new Response("<html>", { status: 404 })],
  ])("a repeat refused (%s) stays deleted and unconfirmed", async (_name, answer) => {
    await unconfirm();
    expect(await del(scripted(answer()).client)).toBeInstanceOf(OfscpHttpError);
    for (const copy of [shown(), retained(sentStore)]) {
      expect(copy.deletedAt).toBeString();
      expect(copy.unconfirmedDelete).toBe(true);
    }
  });

  test("a repeat answered not_found is confirmed; a first delete's is a refusal", async () => {
    await unconfirm();
    expect(await del(scripted(problem(404, "not_found")).client)).toBeUndefined();
    expect(shown().unconfirmedDelete).toBeUndefined();
    expect(retained(sentStore).unconfirmedDelete).toBeUndefined();

    upsertDmMessage(DM, {
      id: "m2",
      holder: HOLDER,
      author: ME,
      content: { text: "two" },
      createdAt: CREATED,
      mine: true,
    });
    const message = dmThread(DM).find((m) => m.id === "m2");
    if (!message) throw new Error("no m2");
    const { client } = scripted(problem(404, "not_found"));
    await expect(deleteDm({ ...args(client), message })).rejects.toBeInstanceOf(OfscpHttpError);
    expect(message.deletedAt).toBeUndefined();
  });

  test("the provider's tombstone confirms it", async () => {
    await unconfirm();
    tombstoneDmMessage(DM, SENT, E1);
    expect(shown().unconfirmedDelete).toBeUndefined();
    const copy = { id: "m1", author: ME, createdAt: CREATED, content: {}, deletedAt: E1 };
    sentStore.mergeCopy(DM, copy);
    expect(retained(sentStore).unconfirmedDelete).toBeUndefined();
  });

  test("showing the retained copies again while it is out does not decide it", async () => {
    const { client, requests } = heldClient();
    const pending = del(client);
    await until(() => requests.length === 1);
    const ws = {
      on: () => () => {},
      onResume: () => () => undefined,
      subscribe() {},
      unsubscribe() {},
      // One connection, taking the conversation's events (`ReactionTracker`).
      connection: 1,
      state: "connected",
      onState: () => () => undefined,
      async whenSubscribed() {},
    } as unknown as OfscpWsClient;
    await openConversation({
      client: new OfscpClient({
        baseUrl: "https://h",
        fetch: (async () => Response.json({ items: [], page: {} })) as unknown as typeof fetch,
      }),
      ws,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      sentStore,
      ...NO_SENT_HISTORY,
    });
    requests[0]?.answer(403, { errorCode: "forbidden" });
    expect(await pending).toBeInstanceOf(OfscpHttpError);
    expect(shown().deletedAt).toBeUndefined();
    expect(shown().content.text).toBe("original");
  });
});

test("the notices say what is true of the holder", () => {
  const unconfirmed = new DmUnconfirmedError(new TypeError("x"));
  for (const holder of ["b.test", null]) {
    const notice = dmChangeNotice(unconfirmed, "delete", holder);
    expect(notice).toContain("The recipient may still see the message");
    expect(notice).toContain("send the delete again");
    expect(notice.includes("with b.test")).toBe(holder !== null);
  }
  expect(dmChangeNotice(unconfirmed, "edit", null)).toBe(DM_UNCONFIRMED_NOTICE);
  expect(DM_UNCONFIRMED_SEND_NOTICE).not.toContain("eopen");
});

describe("a confirmed edit after one of unknown outcome", () => {
  const ok = (text: string) =>
    new Response(JSON.stringify(stored(text, E1)), {
      headers: { "content-type": "application/json" },
    });
  const lost = () => edit(scripted(new Response("", { status: 502 })).client, "B");

  test("may be replaced by it", async () => {
    await lost();
    expect(await edit(scripted(ok("C")).client, "C")).toEqual({ mayBeReplaced: true });
  });
  test("the same text again may not", async () => {
    await lost();
    expect(await edit(scripted(ok("B")).client, "B")).toBeUndefined();
  });
  test("queued behind it: told too", async () => {
    const { client, requests } = heldClient();
    const answer = (held: Held | undefined, status: number, body?: unknown) =>
      held?.answer(status, body);
    const first = edit(client, "B");
    const second = edit(client, "C");
    await until(() => requests.length === 1);
    answer(requests[0], 500);
    await until(() => requests.length === 2);
    answer(requests[1], 200, stored("C", E1));
    expect(await first).toBeInstanceOf(DmUnconfirmedError);
    expect(await second).toEqual({ mayBeReplaced: true });
  });

  test("every edit is told, until the provider would refuse the lost one", async () => {
    const start = Date.parse(CREATED);
    setSystemTime(start);
    await lost();
    const told = { mayBeReplaced: true as const };
    expect(await edit(scripted(ok("C")).client, "C")).toEqual(told);
    expect(await edit(scripted(ok("D")).client, "D")).toEqual(told);
    await reload(sentStore);
    // Twice the §4.5 skew after the lost request was sent, on this clock.
    setSystemTime(start + 599_000);
    expect(await edit(scripted(ok("E")).client, "E")).toEqual(told);
    setSystemTime(start + 600_000);
    expect(await edit(scripted(ok("F")).client, "F")).toBeUndefined();
  });
  test.each([["in the page"], ["after a reload"]])(
    "a lost edit is not told of once its time is over, %s",
    async (where) => {
      const start = Date.parse(CREATED);
      setSystemTime(start);
      await lost();
      if (where === "after a reload") await reload(sentStore);
      // The kept edit is still the message's version, with when it was sent.
      expect(shown().localVersion?.attemptedAt).toBe(start);
      setSystemTime(start + 24 * 3600_000);
      expect(await edit(scripted(ok("C")).client, "C")).toBeUndefined();
      setSystemTime(start + 24 * 3600_000 + 590_000);
      expect(await edit(scripted(ok("D")).client, "D")).toBeUndefined();
    },
  );
  test("each lost edit is told of, not only the latest", async () => {
    await lost();
    await edit(scripted(new Response("", { status: 502 })).client, "C");
    expect(await edit(scripted(ok("C")).client, "C")).toEqual({ mayBeReplaced: true });
  });
  test("an edit answered is not told of", async () => {
    const { client, requests } = heldClient();
    const first = edit(client, "B");
    await until(() => requests.length === 1);
    // While it is unanswered, it may still land: noted from the moment it is sent.
    expect(mayBeReplacedLate(ACCOUNT, { dmId: DM, id: "m1" }, "C")).toBe(true);
    requests[0]?.answer(200, stored("B", E1));
    await first;
    expect(await edit(scripted(ok("C")).client, "C")).toBeUndefined();
  });
  test("a refused edit is not told of", async () => {
    await edit(scripted(problem(403, "forbidden")).client, "B");
    expect(await edit(scripted(ok("C")).client, "C")).toBeUndefined();
  });
  test("another sign-in is not told of this one's edits in the tab", () => {
    const message = { dmId: DM, id: "m1" };
    noteLateEdit(ACCOUNT, message, "B", Date.now());
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(true);
    expect(mayBeReplacedLate({ ...ACCOUNT, keyId: "k2" }, message, "C")).toBe(false);
    expect(mayBeReplacedLate({ ...ACCOUNT, actor: "eve@h.example" }, message, "C")).toBe(false);
  });
  test("forgetting one request leaves another with the same text", () => {
    const message = { dmId: DM, id: "m1" };
    const now = Date.now();
    noteLateEdit(ACCOUNT, message, "B", now - 1000);
    noteLateEdit(ACCOUNT, message, "B", now);
    forgetLateEdit(ACCOUNT, message, "B", now);
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(true);
    forgetLateEdit(ACCOUNT, message, "B", now - 1000);
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(false);
    expect(tab.keys()).toEqual([]);
  });
  test("a lost edit that a server copy shows landed is not told of", async () => {
    await lost();
    await reload(sentStore, [stored("B", new Date().toISOString())]);
    expect(await edit(scripted(ok("C")).client, "C")).toBeUndefined();
  });
  test("a copy that cannot be its result settles nothing", async () => {
    await lost();
    // Edited before the provider could have accepted the lost request (§4.5).
    const before = new Date(Date.now() - LATE_EDIT_MS).toISOString();
    await reload(sentStore, [stored("B", before)]);
    expect(await edit(scripted(ok("C")).client, "C")).toEqual({ mayBeReplaced: true });
  });
  test("a copy that two lost requests of its text could be the result of settles neither", () => {
    const message = { dmId: DM, id: "m1" };
    const now = Date.now();
    noteLateEdit(ACCOUNT, message, "B", now - 1000);
    noteLateEdit(ACCOUNT, message, "B", now);
    settleLateEdits(ACCOUNT, message, {
      content: { text: "B" },
      editedAt: new Date(now).toISOString(),
    });
    // Each is still noted: the one answered goes, the other stays.
    forgetLateEdit(ACCOUNT, message, "B", now);
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(true);
  });
  test("a tombstone settles every lost edit: none lands on it", () => {
    const message = { dmId: DM, id: "m1" };
    noteLateEdit(ACCOUNT, message, "B", Date.now());
    noteLateEdit(ACCOUNT, message, "D", Date.now());
    settleLateEdits(ACCOUNT, message, { content: { text: "" }, deletedAt: E1 });
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(false);
    expect(tab.keys()).toEqual([]);
  });
  test("another message's edits are not", async () => {
    await lost();
    const m2 = {
      id: "m2",
      holder: HOLDER,
      author: ME,
      content: { text: "two" },
      createdAt: CREATED,
    };
    upsertDmMessage(DM, { ...m2, mine: true });
    const { client } = scripted(Response.json({ ...stored("C", E1), id: "m2" }, { headers: {} }));
    expect(await editDm({ ...args(client), message: m2, text: "C" })).toBeUndefined();
  });
  test("an unconfirmed edit the retained copy holds counts, for a later sign-in too", async () => {
    sentStore.append(DM, {
      id: "m1",
      author: ME,
      content: { text: "B" },
      createdAt: CREATED,
      localVersion: { attemptedAt: Date.now() - 1000 },
    });
    signIn({ ...ACCOUNT, keyId: "k2" });
    await reload(sentStore);
    expect(await edit(scripted(ok("C")).client, "C")).toEqual({ mayBeReplaced: true });
  });
  test("a retained edit never sent, or sent too long ago, does not", async () => {
    for (const localVersion of [{}, { attemptedAt: Date.now() - LATE_EDIT_MS }]) {
      sentStore.restore(DM, {
        id: "m1",
        author: ME,
        content: { text: "B" },
        createdAt: CREATED,
        clientMessageId: "c1",
        localVersion,
      });
      await reload(sentStore);
      expect(await edit(scripted(ok("C")).client, "C")).toBeUndefined();
    }
  });
});

test("a server copy of the same version clears the unconfirmed-delete marker", () => {
  const copy = { id: "m1", author: ME, content: { text: "" }, createdAt: CREATED, deletedAt: E1 };
  upsertDmMessage(DM, { ...copy, holder: HOLDER, unconfirmedDelete: true });
  expect(shown().unconfirmedDelete).toBe(true);
  upsertDmMessage(DM, { ...copy, holder: HOLDER });
  expect(shown().unconfirmedDelete).toBeUndefined();
});
