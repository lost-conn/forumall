/**
 * Sends no answer has confirmed (`dm-unsent.ts`): shown again, with their retry,
 * after a logout or reload emptied the thread, until the provider is known to
 * have them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message, WsEnvelope } from "@forumall/shared";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import { DM_RESTORED_SEND_NOTICE, dmRefusedSendNotice } from "../src/components/dms/dm-errors.ts";
import { resendOf, retrySendDm, sendDm } from "../src/components/dms/dm-send.ts";
import {
  type DmNoticeSlot,
  confirmUnsentDm,
  discardUnsentDm,
  restoreUnsentDms,
  showUnsentDms,
} from "../src/components/dms/dm-unsent.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearDms, dmThread, upsertDmMessage } from "../src/stores/dms.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { DM, SAME_PROVIDER, memBackend } from "./helpers/dm-fixtures.ts";
import { CREATED, ME, heldClient, until } from "./helpers/dm-held.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

const ACCOUNT = { actor: ME, host: "h.example", keyId: "k" };
/**
 * The counterparty shares the caller's provider, which holds the caller's
 * messages and sends their live copies (§7.4).
 */
const BOB = "bob@h.example";
const HOLDER = "h.example";

let tab: ReturnType<typeof stubTabStorage>;
let sentStore: DmSentStore;
let held: ReturnType<typeof heldClient>;
beforeEach(() => {
  clearDms();
  clearTimelineHeads();
  tab = stubTabStorage();
  sentStore = new DmSentStore(ME, memBackend());
  held = heldClient();
  setSessionAuth({ client: held.client, stored: { ...ACCOUNT, handle: "a", deviceName: "d" } });
});
afterEach(() => {
  clearSession();
  tab.restore();
});

const args = () => ({
  client: held.client,
  dmId: DM,
  me: ME,
  counterparty: BOB,
  sentStore,
});
const send = async (text = "hi") => {
  const before = held.requests.length;
  const sending = sendDm({ ...args(), text, mime: "text/markdown" }).catch((e: unknown) => e);
  await until(() => held.requests.length === before + 1);
  return { sending, request: held.requests[before] };
};
/** Retry the conversation's failed echo; its request, held. */
const retry = async () => {
  const echo = dmThread(DM).find((m) => m.failed);
  const resend = echo && resendOf(echo);
  if (!resend) throw new Error("no retry");
  const before = held.requests.length;
  const sending = retrySendDm({ ...args(), ...resend }).catch((e: unknown) => e);
  await until(() => held.requests.length === before + 1);
  return { sending, request: held.requests[before] };
};
const answer = { id: "m9", author: ME, content: { text: "hi" }, createdAt: CREATED };
/** As a logout or reload does. */
const lose = () => clearDms();
const restore = () => restoreUnsentDms(ACCOUNT, DM, BOB, sentStore);
const rows = () => dmThread(DM).map((m) => [m.content.text, m.pending, m.failed]);
const refused = (errorCode = "x") => ({ title: "Not allowed here", errorCode });

test("a send out at the reload is back with its retry, under its own id", async () => {
  await send();
  const id = dmThread(DM)[0]?.clientMessageId;
  lose();
  expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
  expect(rows()).toEqual([["hi", false, true]]);
  const echo = dmThread(DM)[0];
  const resend = echo && resendOf(echo);
  if (!resend) throw new Error("no retry");
  expect(resend).toEqual({ text: "hi", mime: "text/markdown", clientMessageId: id as string });
  const retried = retrySendDm({ ...args(), ...resend });
  await until(() => held.requests.length === 2);
  held.requests[1]?.answer(201, { message: answer });
  await retried.catch(() => {});
});

describe("a send is kept, and said to be", () => {
  test.each([
    ["refused", 403, true],
    ["declined", 503, true],
  ])("%s: not delivered, and why", async (_name, status, failed) => {
    const { sending, request } = await send();
    request?.answer(status, status === 503 ? { errorCode: "service_unavailable" } : refused());
    const err = await sending;
    expect(dmThread(DM)[0]?.failed).toBe(failed as true);
    expect(restore()).toBeNull();
    expect(dmThread(DM).length).toBe(1);
    lose();
    expect(restore()).toBe(dmRefusedSendNotice((err as Error).message));
    expect(rows()).toEqual([["hi", false, true]]);
  });

  test("of unknown outcome: it may have gone through", async () => {
    const { sending, request } = await send();
    request?.answer(502, {});
    await sending;
    lose();
    expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
  });

  test("refused when retried after an attempt of unknown outcome: it may have gone through", async () => {
    await send();
    lose();
    restore();
    const retried = await retry();
    retried.request?.answer(403, refused());
    await retried.sending;
    lose();
    expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
  });

  test("refused again when retried after a refusal: not delivered", async () => {
    const first = await send();
    first.request?.answer(403, refused());
    await first.sending;
    const retried = await retry();
    retried.request?.answer(403, refused());
    const err = await retried.sending;
    lose();
    expect(restore()).toBe(dmRefusedSendNotice((err as Error).message));
  });

  test("one refused and one unknown: they may have gone through", async () => {
    const one = await send("one");
    await send("two");
    one.request?.answer(403, refused());
    await one.sending;
    lose();
    expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
  });
});

test("a retry of a retry is one send, shown once", async () => {
  const first = await send();
  first.request?.answer(403, refused());
  await first.sending;
  for (let i = 0; i < 2; i += 1) {
    const retried = await retry();
    retried.request?.answer(403, refused());
    await retried.sending;
  }
  // One entry in the tab, however often it was retried.
  expect([...tab.items.values()].map((v) => (JSON.parse(v) as unknown[]).length)).toEqual([1]);
  lose();
  restore();
  expect(rows()).toEqual([["hi", false, true]]);
});

test("a delivered send is forgotten", async () => {
  const { sending, request } = await send();
  request?.answer(201, answer);
  expect(await sending).toBeString();
  expect(tab.keys()).toEqual([]);
});

test("several keep their order and their own fate", async () => {
  const one = await send("one");
  await send("two");
  await send("three");
  one.request?.answer(201, { ...answer, content: { text: "one" } });
  await one.sending;
  lose();
  restore();
  expect(rows().sort()).toEqual([
    ["three", false, true],
    ["two", false, true],
  ]);
});

test.each([["the thread"], ["the sent store"]])(
  "found delivered in %s, it is not shown and forgotten",
  async (where) => {
    await send();
    const clientMessageId = dmThread(DM)[0]?.clientMessageId as string;
    lose();
    if (where === "the thread") upsertDmMessage(DM, { ...answer, holder: HOLDER, clientMessageId });
    else sentStore.append(DM, { ...answer, clientMessageId });
    expect(restore()).toBeNull();
    expect(dmThread(DM).some((m) => m.failed)).toBe(false);
    expect(tab.keys()).toEqual([]);
  },
);

test("discarded, its row goes and does not come back", async () => {
  const kept = await send("kept");
  await send("dropped");
  kept.request?.answer(403, refused());
  await kept.sending;
  lose();
  restore();
  const dropped = dmThread(DM).find((m) => m.content.text === "dropped");
  discardUnsentDm(ACCOUNT, DM, dropped?.clientMessageId as string);
  expect(rows()).toEqual([["kept", false, true]]);
  lose();
  restore();
  expect(rows()).toEqual([["kept", false, true]]);
});

test("is another sign-in's and conversation's to see nothing of", async () => {
  await send();
  lose();
  expect(restoreUnsentDms({ ...ACCOUNT, actor: "other@h.example" }, DM, BOB, sentStore)).toBeNull();
  expect(restoreUnsentDms({ ...ACCOUNT, keyId: "k2" }, DM, BOB, sentStore)).toBeNull();
  expect(restoreUnsentDms(ACCOUNT, "dm_other", BOB, sentStore)).toBeNull();
  expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
});

test("a send by another actor than the held sign-in's is not kept for it", async () => {
  const sending = sendDm({ ...args(), me: "eve@h.example", text: "hi" }).catch((e: unknown) => e);
  await until(() => held.requests.length === 1);
  expect(tab.keys()).toEqual([]);
  held.requests[0]?.answer(502, {});
  await sending;
  expect(tab.keys()).toEqual([]);
});

test("nobody signed in: nothing is kept", async () => {
  clearSession();
  await send();
  expect(tab.keys()).toEqual([]);
});

test("a full local storage does not keep the message from being sent", async () => {
  sentStore.rememberCounterparty = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  const { request } = await send();
  expect(request?.method).toBe("POST");
  expect(rows()).toEqual([["hi", true, undefined]]);
});

describe("a copy of the message that carries its id confirms it", () => {
  /** A conversation opened with this history, and its live `dm.message`. */
  async function opened(history: Message[]) {
    const listeners = new Set<(e: WsEnvelope) => void>();
    const ws = {
      on(type: string, cb: (e: WsEnvelope) => void) {
        if (type === "dm.message") listeners.add(cb);
        return () => listeners.delete(cb);
      },
      subscribe() {},
      onResume: () => () => undefined,
      unsubscribe() {},
      // One connection, taking the conversation's events (`ReactionTracker`).
      connection: 1,
      state: "connected",
      onState: () => () => undefined,
      async whenSubscribed() {},
    } as unknown as OfscpWsClient;
    const client = {
      async get(path: string) {
        const items = path.startsWith(`/api/dms/${DM}/messages`) ? history : [];
        return { data: { items, page: { nextCursor: null } } };
      },
    } as unknown as OfscpClient;
    const handle = await openConversation({
      client,
      ws,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      sentStore,
      ...SAME_PROVIDER,
    });
    const live = (message: Message) => {
      for (const cb of listeners) {
        cb({ type: "dm.message", ts: CREATED, data: { dmId: DM, message } } as WsEnvelope);
      }
    };
    return { handle, live };
  }
  /** A send whose answer was lost, shown again after a reload (by `show`). */
  const lostAnswer = async (show: () => unknown = restore) => {
    const { sending, request } = await send();
    request?.answer(502, {});
    await sending;
    const clientMessageId = dmThread(DM)[0]?.clientMessageId as string;
    lose();
    show();
    return { ...answer, content: { mime: "text/markdown", text: "hi" }, clientMessageId };
  };

  test.each([["on a history page"], ["live"]])(
    "%s: one row, kept, never shown again",
    async (how) => {
      const copy = (await lostAnswer()) as Message;
      const { handle, live } = await opened(how === "live" ? [] : [copy]);
      if (how === "live") live(copy);
      expect(rows()).toEqual([["hi", false, false]]);
      expect(sentStore.list(DM).map((m) => [m.id, m.clientMessageId])).toEqual([
        ["m9", copy.clientMessageId],
      ]);
      handle.close();
      lose();
      expect(restore()).toBeNull();
      expect(tab.keys()).toEqual([]);
    },
  );

  describe("the composer's notice of it", () => {
    let said: string | null;
    let stop: () => void;
    const slot: DmNoticeSlot = {
      error: () => said,
      setError: (error) => {
        said = error;
      },
    };
    const shownAgain = () => {
      said = null;
      stop = showUnsentDms(ACCOUNT, DM, BOB, sentStore, slot);
    };
    afterEach(() => stop());

    test("is taken back once a history page loaded after it confirms the send", async () => {
      const copy = (await lostAnswer(shownAgain)) as Message;
      expect(said).toBe(DM_RESTORED_SEND_NOTICE);
      const { handle } = await opened([copy]);
      expect(said).toBeNull();
      handle.close();
    });
    test("is not, while the send is not confirmed", async () => {
      const copy = { ...(await lostAnswer(shownAgain)), author: BOB } as Message;
      const { handle } = await opened([copy]);
      expect(said).toBe(DM_RESTORED_SEND_NOTICE);
      handle.close();
    });
    test("leaves what was said since", async () => {
      const copy = (await lostAnswer(shownAgain)) as Message;
      said = "Upload failed.";
      const { handle } = await opened([copy]);
      expect(said).toBe("Upload failed.");
      handle.close();
    });
    test("is taken back when the send is discarded", async () => {
      await lostAnswer(shownAgain);
      discardUnsentDm(ACCOUNT, DM, dmThread(DM)[0]?.clientMessageId as string);
      expect(said).toBeNull();
    });
  });

  test("another author's copy with the same id confirms nothing", async () => {
    const copy = { ...(await lostAnswer()), author: BOB } as Message;
    const { handle } = await opened([copy]);
    handle.close();
    lose();
    expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
  });

  test("a copy another provider served confirms nothing: only the recipient's holds the send", async () => {
    const copy = (await lostAnswer()) as Message;
    confirmUnsentDm(
      ACCOUNT,
      DM,
      sentStore,
      { counterparty: BOB, holder: "elsewhere.example" },
      copy,
    );
    expect(sentStore.list(DM)).toEqual([]);
    lose();
    expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
  });
});

/**
 * Sends kept by a client from before echoes named their holder: such a client
 * sent every DM to the recipient's provider, which is the holder they are read
 * with, so they are shown, retried and confirmed as before.
 */
describe("a send kept before echoes named their holder", () => {
  /** A send of unknown outcome, kept as that client kept it. */
  const keptBeforeHolders = async () => {
    const { sending, request } = await send();
    request?.answer(502, {});
    await sending;
    const [name, ...more] = tab.keys();
    if (name === undefined || more.length > 0) throw new Error("expected one kept list");
    const entries = JSON.parse(tab.items.get(name) as string) as { echo: { holder?: string } }[];
    const before = entries.map(({ echo: { holder, ...echo }, ...entry }) => {
      expect(holder).toBe(HOLDER);
      return { ...entry, echo };
    });
    sessionStorage.setItem(name, JSON.stringify(before));
    const clientMessageId = dmThread(DM)[0]?.clientMessageId as string;
    lose();
    return clientMessageId;
  };

  test("is shown again with its retry, held by the recipient's provider", async () => {
    const clientMessageId = await keptBeforeHolders();
    expect(restore()).toBe(DM_RESTORED_SEND_NOTICE);
    expect(rows()).toEqual([["hi", false, true]]);
    expect(dmThread(DM)[0]?.holder).toBe(HOLDER);
    const retried = await retry();
    expect(retried.request?.body).toMatchObject({ clientMessageId });
    retried.request?.answer(201, answer);
    await retried.sending;
    expect(rows()).toEqual([["hi", false, false]]);
    expect(dmThread(DM).map((m) => [m.holder, m.id])).toEqual([[HOLDER, "m9"]]);
    expect(tab.keys()).toEqual([]);
  });

  test("is confirmed by the recipient's provider's copy, and by no other's", async () => {
    const clientMessageId = await keptBeforeHolders();
    const copy = { ...answer, clientMessageId } as Message;
    confirmUnsentDm(
      ACCOUNT,
      DM,
      sentStore,
      { counterparty: BOB, holder: "elsewhere.example" },
      copy,
    );
    expect(tab.keys().length).toBe(1);
    confirmUnsentDm(ACCOUNT, DM, sentStore, { counterparty: BOB, holder: HOLDER }, copy);
    expect(sentStore.list(DM).map((m) => [m.id, m.clientMessageId])).toEqual([
      ["m9", clientMessageId],
    ]);
    expect(tab.keys()).toEqual([]);
  });
});
