/**
 * What a DM send, retry, edit, delete or reaction comes to when the sign-ins
 * change while it waits (`stores/sign-in-hold.ts`): another tab of the browser
 * logging in does not touch this tab's, another tab logging out of the same key
 * ends it, and after a logout the same account's next sign-in shows how its
 * earlier one's actions ended.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message, WsEnvelope } from "@forumall/shared";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import { deleteDm, editDm } from "../src/components/dms/dm-mutations.ts";
import { toggleDmReaction } from "../src/components/dms/dm-reactions.ts";
import { retrySendDm, sendDm } from "../src/components/dms/dm-send.ts";
import { SESSION_KEY, type StoredSession, logout as authLogout } from "../src/lib/auth.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { optimisticId } from "../src/lib/optimistic-id.ts";
import { isSignedOut } from "../src/lib/sign-outs.ts";
import {
  addDmOptimistic,
  addDmReactionAgg,
  clearDms,
  dmConversations,
  dmReactionsFor,
  dmThread,
  hasUnsettledDmCopy,
  markDmFailed,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import {
  clearSession,
  endSessionWork,
  onSignInEndedElsewhere,
  session,
  setSessionAuth,
  signedOutSignal,
} from "../src/stores/session.ts";
import { type SignInHold, SignedOutError, holdSignIn } from "../src/stores/sign-in-hold.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { DM, SAME_PROVIDER, memBackend, reaction } from "./helpers/dm-fixtures.ts";
import {
  E1,
  E2,
  type Held,
  answerUnanswered,
  drain,
  heldClient,
  until,
} from "./helpers/dm-held.ts";

const HOST = "h.example";
const ALICE = `alice@${HOST}`;
const BOB = `bob@${HOST}`;
/** The message the tests act on, as (holder, id): both are on one provider. */
const M1 = { holder: HOST, id: "m1" } as const;
const CREATED = "2026-11-27T10:00:00Z";
const stored = (actor: string, keyId: string): StoredSession => ({
  actor,
  host: HOST,
  keyId,
  handle: "x",
  deviceName: "d",
});
/** This tab's sign-in. */
const MINE = stored(ALICE, "key_mine");

const storage = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let sentStore: DmSentStore;

/** Puts back the auth controller's teardown, if another test file loaded it. */
let teardownBack: () => void = () => {};

beforeEach(() => {
  // What another tab's logout does to the hold, not the teardown of the whole
  // sign-in that follows in the app (`auth-controller.ts`, e2e client-sessions).
  teardownBack = onSignInEndedElsewhere(() => {});
  storage.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  clearDms();
  clearTimelineHeads();
  sentStore = new DmSentStore(ALICE, memBackend());
  signIn(MINE);
});
afterEach(async () => {
  // What a failed test left waiting must not still be unsettled in the next one.
  await answerUnanswered(500);
  logOutHere();
  teardownBack();
  clearTimelineHeads();
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** A login, as any tab stores it. */
const storeLogin = (of: StoredSession) => storage.set(SESSION_KEY, JSON.stringify(of));

/** Sign in in this tab, as the auth controller does. */
function signIn(of: StoredSession): void {
  storeLogin(of);
  const client = new OfscpClient({ baseUrl: `https://${HOST}`, actor: of.actor });
  setSessionAuth({ client, stored: of });
}

/** Log out in this tab, as the auth controller does. */
function logOutHere(): void {
  endSessionWork();
  clearDms();
  clearSession();
}

/** Another tab logs out of `of`, and the event of it reaches this tab. */
async function logOutElsewhere(of: StoredSession): Promise<void> {
  await authLogout(new OfscpClient({ baseUrl: `https://${HOST}` }), of, {
    keyStore: new MemoryKeyStore(),
  });
  globalThis.dispatchEvent(new Event("storage"));
}

/** What a rejected promise rejected with (never an unhandled rejection). */
const failure = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (err: unknown) => err,
  );

const message = (text: string, over: Partial<Message> = {}): Message => ({
  id: "m1",
  type: "message",
  author: ALICE,
  content: { mime: "text/plain", text },
  createdAt: CREATED,
  attachments: [],
  metadata: [],
  ...over,
});

const thread = () =>
  dmThread(DM).map((m) => (m.deletedAt !== undefined ? "deleted" : (m.content.text ?? "")));
const kept = () =>
  sentStore.list(DM).map((m) => (m.deletedAt !== undefined ? "deleted" : (m.content.text ?? "")));
const reactors = () => dmReactionsFor(DM, M1).flatMap((g) => g.authors);

interface Ask {
  client: OfscpClient;
  /** The click's hold, where the caller reads the key before it calls. */
  signIn: SignInHold;
  /** Resolves once the key is read. */
  keyRead: Promise<void>;
}
interface Action {
  /** Put in place what the action is about. */
  given(): void;
  run(ask: Ask): Promise<unknown>;
  /** The provider's answer that it is done. */
  accept: [status: number, body?: unknown];
  /** What the stores show. */
  shown(): unknown;
  before: unknown;
  done: unknown;
}

const mutation = ({ client, keyRead }: Ask) => ({
  client,
  deliveryClient: keyRead.then(() => null),
  dmId: DM,
  message: { ...message("old"), holder: HOST },
  me: ALICE,
  sentStore,
});
const send = ({ client, signIn }: Ask) => ({
  client,
  dmId: DM,
  me: ALICE,
  counterparty: BOB,
  text: "hello",
  mime: "text/plain",
  sentStore,
  clientMessageId: "c1",
  signIn,
});
const reacting = ({ client, signIn }: Ask, has: boolean) => ({
  client,
  dmId: DM,
  messageId: "m1",
  holder: HOST,
  messageAuthor: ALICE,
  me: ALICE,
  key: "+1",
  has,
  signIn,
});
const storedMessage = (): void => {
  upsertDmMessage(DM, { ...message("old"), holder: HOST, mine: true });
  sentStore.append(DM, message("old"));
};
const failedEcho = (): void => {
  const echo = {
    ...message("hello"),
    id: optimisticId("c1"),
    holder: HOST,
    clientMessageId: "c1",
  };
  addDmOptimistic(DM, echo);
  markDmFailed(DM, "c1");
};

const SEND: Action = {
  given: () => undefined,
  run: async (ask) => {
    await ask.keyRead;
    return sendDm(send(ask));
  },
  accept: [201, message("hello")],
  shown: () => dmThread(DM).map((m) => m.id),
  before: [],
  done: ["m1"],
};
const RETRY: Action = {
  given: failedEcho,
  run: async (ask) => {
    await ask.keyRead;
    return retrySendDm(send(ask));
  },
  accept: [201, message("hello")],
  shown: () => dmThread(DM).map((m) => [m.id, m.failed === true]),
  before: [[optimisticId("c1"), true]],
  done: [["m1", false]],
};
const EDIT: Action = {
  given: storedMessage,
  run: (ask) => editDm({ ...mutation(ask), text: "new" }),
  accept: [200, message("new", { editedAt: E1 })],
  shown: () => [thread(), kept()],
  before: [["old"], ["old"]],
  done: [["new"], ["new"]],
};
const DELETE: Action = {
  given: storedMessage,
  run: (ask) => deleteDm(mutation(ask)),
  accept: [204],
  shown: () => [thread(), kept()],
  before: [["old"], ["old"]],
  done: [["deleted"], ["deleted"]],
};
const REACT: Action = {
  given: storedMessage,
  run: async (ask) => {
    await ask.keyRead;
    return toggleDmReaction(reacting(ask, false));
  },
  accept: [204],
  shown: reactors,
  before: [],
  done: [ALICE],
};
const UNREACT: Action = {
  given: () => {
    storedMessage();
    addDmReactionAgg(DM, HOST, reaction({ author: ALICE }));
  },
  run: async (ask) => {
    await ask.keyRead;
    return toggleDmReaction(reacting(ask, true));
  },
  accept: [204],
  shown: reactors,
  before: [ALICE],
  done: [],
};
const ACTIONS: [string, Action][] = [
  ["send", SEND],
  ["retry", RETRY],
  ["edit", EDIT],
  ["delete", DELETE],
  ["reaction", REACT],
  ["reaction removal", UNREACT],
];

/** Start `action`, its key not read yet. */
function start(action: Action, client: OfscpClient) {
  let keyRead = (): void => {};
  const read = new Promise<void>((resolve) => {
    keyRead = resolve;
  });
  const failed = failure(action.run({ client, signIn: holdSignIn(), keyRead: read }));
  return { keyRead, failed };
}

/** Wait until the action sent its one request. */
async function only(requests: Held[]): Promise<Held> {
  await until(() => requests.length > 0);
  const [request] = requests;
  if (!request || requests.length !== 1) throw new Error("not one request");
  return request;
}

/** Start `action` and wait until its request has been sent. */
async function startSent(action: Action) {
  const { client, requests } = heldClient();
  action.given();
  const { keyRead, failed } = start(action, client);
  keyRead();
  return { request: await only(requests), failed };
}

/** A client that answers its first request `503` + `Retry-After` and the next ones `accept`. */
function warmingUp(accept: Action["accept"], onWait: () => Promise<void>) {
  const requests: string[] = [];
  const client = new OfscpClient({
    baseUrl: `https://${HOST}`,
    fetch: (async (_url: string, init: RequestInit) => {
      requests.push(String(init.method));
      if (requests.length === 1) {
        return new Response("{}", { status: 503, headers: { "retry-after": "1" } });
      }
      const [status, body] = accept;
      const headers = { "content-type": "application/json" };
      return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
    }) as unknown as typeof fetch,
    sleep: onWait,
  });
  return { client, requests };
}

const ELSEWHERE: [string, () => Promise<void>][] = [
  [
    "another account's login",
    async () => {
      storeLogin(stored(BOB, "key_tab2"));
      globalThis.dispatchEvent(new Event("storage"));
    },
  ],
  [
    "the same account's login",
    async () => {
      storeLogin(stored(ALICE, "key_tab2"));
      globalThis.dispatchEvent(new Event("storage"));
    },
  ],
  [
    "another account's login and logout",
    async () => {
      const other = stored(BOB, "key_tab2");
      storeLogin(other);
      await logOutElsewhere(other);
    },
  ],
];

describe("in another tab,", () => {
  for (const [what, elsewhere] of ELSEWHERE) {
    for (const [name, action] of ACTIONS) {
      test(`${what} before the key is read leaves a ${name} as it was`, async () => {
        const { client, requests } = heldClient();
        action.given();
        const { keyRead, failed } = start(action, client);
        await elsewhere();
        keyRead();
        (await only(requests)).answer(...action.accept);
        expect(await failed).toBeNull();
        expect(action.shown()).toEqual(action.done);
      });

      test(`${what} while a ${name} is in flight leaves it as it was`, async () => {
        const { request, failed } = await startSent(action);
        await elsewhere();
        request.answer(...action.accept);
        expect(await failed).toBeNull();
        expect(action.shown()).toEqual(action.done);
      });

      test(`${what} during the Retry-After wait of a ${name} leaves it as it was`, async () => {
        const { client, requests } = warmingUp(action.accept, elsewhere);
        action.given();
        const { keyRead, failed } = start(action, client);
        keyRead();
        expect(await failed).toBeNull();
        expect(requests.length).toBe(2);
        expect(action.shown()).toEqual(action.done);
      });

      test(`${what} and then a click on a ${name}: it is made as this tab's account`, async () => {
        await elsewhere();
        const { request, failed } = await startSent(action);
        request.answer(...action.accept);
        expect(await failed).toBeNull();
        expect(session.actor).toBe(ALICE);
        expect(action.shown()).toEqual(action.done);
      });
    }

    for (const [name, action] of [
      ["edit", EDIT],
      ["delete", DELETE],
      ["reaction", REACT],
      ["reaction removal", UNREACT],
    ] as const) {
      test(`${what}, then a refusal: the ${name} is reverted`, async () => {
        const { request, failed } = await startSent(action);
        await elsewhere();
        request.answer(403);
        expect(await failed).not.toBeNull();
        expect(action.shown()).toEqual(action.before);
      });
    }
  }

  for (const [name, action] of ACTIONS) {
    for (const replaced of [false, true]) {
      const how = replaced ? "replaced by a login, then logged out of" : "logged out of";
      test(`this tab's key ${how} before the key is read: the ${name} is not sent`, async () => {
        const { client, requests } = heldClient();
        action.given();
        const { keyRead, failed } = start(action, client);
        if (replaced) storeLogin(stored(BOB, "key_tab2"));
        await logOutElsewhere(MINE);
        keyRead();
        const outcome = await Promise.race([failed, drain().then(() => "sent")]);
        expect(outcome).toBeInstanceOf(SignedOutError);
        expect(requests).toEqual([]);
        expect(action.shown()).toEqual(action.before);
      });
    }

    test(`this tab's key logged out of during its Retry-After wait: the ${name} stops`, async () => {
      const { client, requests } = warmingUp(action.accept, () => logOutElsewhere(MINE));
      action.given();
      const { keyRead, failed } = start(action, client);
      keyRead();
      expect(await failed).not.toBeNull();
      expect(requests.length).toBe(1);
    });
  }
});

describe("a logout as the other tabs see it", () => {
  test("is told by the host and the key, and outlives the next login", async () => {
    expect(isSignedOut(MINE)).toBe(false);
    await logOutElsewhere(MINE);
    storeLogin(stored(BOB, "key_tab2"));
    expect(isSignedOut(MINE)).toBe(true);
    expect(isSignedOut(stored(ALICE, "key_tab2"))).toBe(false);
    expect(isSignedOut({ ...MINE, host: "other.example" })).toBe(false);
  });

  test("is seen without its event, at the next look", async () => {
    const hold = holdSignIn();
    const quiet = new OfscpClient({ baseUrl: `https://${HOST}` });
    await authLogout(quiet, MINE, { keyStore: new MemoryKeyStore() });
    expect(hold.signal?.aborted).toBe(false);
    expect(() => hold.assertActive()).toThrow(SignedOutError);
  });

  test("aborts the hold's signal at its event", async () => {
    const hold = holdSignIn();
    await logOutElsewhere(MINE);
    expect(hold.signal?.aborted).toBe(true);
  });

  test("is remembered for the latest fifty", async () => {
    await logOutElsewhere(MINE);
    for (let i = 0; i < 50; i++) await logOutElsewhere(stored(BOB, `key_${i}`));
    expect(isSignedOut(MINE)).toBe(false);
    expect(isSignedOut(stored(BOB, "key_0"))).toBe(true);
  });

  for (const junk of ["{", "null", '{"a":1}', "[1]"]) {
    test(`is nobody's when its record reads ${junk}`, () => {
      storage.set("forumall.signed-out", junk);
      expect(isSignedOut(MINE)).toBe(false);
      expect(() => holdSignIn().assertActive()).not.toThrow();
    });
  }

  test("a login there ends nothing of this tab's sign-in, which keeps its key", () => {
    const signal = signedOutSignal();
    const hold = holdSignIn();
    storeLogin(stored(BOB, "key_tab2"));
    globalThis.dispatchEvent(new Event("storage"));
    expect([signal().aborted, hold.signal?.aborted]).toEqual([false, false]);
  });
});

/** Open the conversation as the page does; `live` delivers a `dm.message`. */
async function open(me: string, history: Message[] = []) {
  const listeners = new Map<string, (e: WsEnvelope) => void>();
  const ws = {
    on(type: string, cb: (e: WsEnvelope) => void) {
      listeners.set(type, cb);
      return () => listeners.delete(type);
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
  const client = new OfscpClient({
    baseUrl: `https://${HOST}`,
    fetch: (async (url: string) => {
      // A message's reactions listing lists what its history copy embeds.
      const listing = /\/messages\/([^/?]+)\/reactions/.exec(String(url));
      const items = listing
        ? ((history.find((m) => m.id === listing[1]) as { reactions?: unknown[] } | undefined)
            ?.reactions ?? [])
        : history;
      return new Response(JSON.stringify({ items, page: { nextCursor: null } }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });
  const handle = await openConversation({
    client,
    ws,
    dmId: DM,
    me,
    counterparty: me === ALICE ? BOB : ALICE,
    sentStore: me === ALICE ? sentStore : new DmSentStore(me, memBackend()),
    ...SAME_PROVIDER,
  });
  const live = (m: Message): void =>
    listeners.get("dm.message")?.({
      id: "evt_1",
      type: "dm.message",
      ts: CREATED,
      data: { dmId: DM, message: m },
    });
  return { handle, live };
}

describe("after a logout,", () => {
  const next = stored(ALICE, "key_next");

  for (const [name, action] of ACTIONS) {
    test(`the same account signed in again before the key is read: a ${name} is not sent`, async () => {
      const { client, requests } = heldClient();
      action.given();
      const { keyRead, failed } = start(action, client);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE);
      keyRead();
      const outcome = await Promise.race([failed, drain().then(() => "sent")]);
      expect(outcome).toBeInstanceOf(SignedOutError);
      expect(requests).toEqual([]);
      expect(kept()).toEqual(action === SEND || action === RETRY ? [] : ["old"]);
      expect(thread()).toEqual(kept());
      expect(reactors()).toEqual([]);
      handle.close();
    });
  }

  for (const [name, action] of [
    ["send", SEND],
    ["retry", RETRY],
  ] as const) {
    test(`a ${name} answered while the same account is back is shown to it`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE);
      expect(thread()).toEqual([]);
      request.answer(201, message("hello"));
      expect(await failed).toBeNull();
      expect(thread()).toEqual(["hello"]);
      expect(dmConversations().map((c) => [c.counterparty, c.lastMessageText])).toEqual([
        [BOB, "hello"],
      ]);
      handle.close();
    });
  }

  for (const [name, action, asked] of [
    ["edit", EDIT, "new"],
    ["delete", DELETE, "deleted"],
  ] as const) {
    for (const [when, answerAt] of [
      ["once the same account has the conversation open again", "open"],
      ["while the same account has not opened it yet", "signed in"],
      ["while nobody is signed in", "signed out"],
    ] as const) {
      for (const accepted of [true, false]) {
        test(`an ${accepted ? "accepted" : "refused"} ${name} answered ${when}`, async () => {
          const { request, failed } = await startSent(action);
          const answer = async () => {
            if (accepted) request.answer(...action.accept);
            else request.answer(403);
            expect((await failed) === null).toBe(accepted);
          };
          logOutHere();
          if (answerAt === "signed out") await answer();
          signIn(next);
          if (answerAt === "signed in") await answer();
          const first = await open(ALICE);
          if (answerAt === "open") {
            expect(thread()).toEqual([asked]);
            await answer();
          }
          const ended = accepted ? asked : "old";
          expect([thread(), kept()]).toEqual([[ended], [ended]]);
          first.handle.close();
          const again = await open(ALICE);
          expect(thread()).toEqual([ended]);
          again.handle.close();
        });
      }
    }

    test(`a ${name} answered 503 while the same account is back is kept`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE);
      request.answer(503);
      expect(await failed).not.toBeNull();
      expect([thread(), kept()]).toEqual([[asked], [asked]]);
      handle.close();
    });

    test(`a newer copy from another device outlives a refused ${name} of the earlier sign-in`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle, live } = await open(ALICE);
      live(message("from my phone", { editedAt: E2 }));
      expect(thread()).toEqual([asked]);
      request.answer(403);
      await failed;
      expect([thread(), kept()]).toEqual([["from my phone"], ["from my phone"]]);
      handle.close();
    });

    test(`once its ${name} is settled, the message is hydrated as settled`, async () => {
      const { request, failed } = await startSent(action);
      request.answer(...action.accept);
      expect(await failed).toBeNull();
      logOutHere();
      signIn(next);
      const { handle, live } = await open(ALICE);
      expect(hasUnsettledDmCopy(DM, M1)).toBe(false);
      live(message("from my phone", { editedAt: E2 }));
      expect(thread()).toEqual([action === EDIT ? "from my phone" : "deleted"]);
      handle.close();
    });

    test(`reopening the conversation while a ${name} is unsettled changes nothing`, async () => {
      const { request, failed } = await startSent(action);
      for (let i = 0; i < 2; i++) {
        const { handle } = await open(ALICE);
        expect(thread()).toEqual([asked]);
        handle.close();
      }
      request.answer(403);
      await failed;
      expect([thread(), kept()]).toEqual([["old"], ["old"]]);
    });

    test(`a ${name} answered while another account has the conversation open`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(stored(BOB, "key_bob"));
      const { handle } = await open(BOB, [message("as bob has it")]);
      request.answer(403);
      await failed;
      expect(thread()).toEqual(["as bob has it"]);
      expect(kept()).toEqual(["old"]);
      handle.close();
    });
  }

  for (const [name, action] of [
    ["reaction", REACT],
    ["reaction removal", UNREACT],
  ] as const) {
    test(`a ${name} refused while the same account is back: what it loaded stands`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE, [message("old")]);
      // The open reads the reactions of the message it did not hold (§7.1).
      await Bun.sleep(5);
      // Asked for again in this sign-in, or not listed by the provider any more.
      if (action === REACT) addDmReactionAgg(DM, HOST, reaction({ author: ALICE }));
      const loaded = reactors();
      request.answer(403);
      await failed;
      expect(reactors()).toEqual(loaded);
      handle.close();
    });
  }
});
