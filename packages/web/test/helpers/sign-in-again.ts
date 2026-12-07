/**
 * The shared setup of the DM sign-in tests (`dm-sign-in-again.test.ts`,
 * `dm-sign-in-after-logout.test.ts`): the tab's sign-in and its storage stand-in,
 * the actions a sign-in can end (send, retry, edit, delete, react), and the open
 * conversation they act in.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message, WsEnvelope } from "@forumall/shared";
import { openConversation } from "../../src/components/dms/dm-controller.ts";
import { deleteDm, editDm } from "../../src/components/dms/dm-mutations.ts";
import { toggleDmReaction } from "../../src/components/dms/dm-reactions.ts";
import { retrySendDm, sendDm } from "../../src/components/dms/dm-send.ts";
import { SESSION_KEY, type StoredSession, logout as authLogout } from "../../src/lib/auth.ts";
import { DmSentStore } from "../../src/lib/dm-store.ts";
import { MemoryKeyStore } from "../../src/lib/key-store.ts";
import { OfscpClient } from "../../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../../src/lib/ofscp-ws.ts";
import { optimisticId } from "../../src/lib/optimistic-id.ts";
import { isSignedOut } from "../../src/lib/sign-outs.ts";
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
} from "../../src/stores/dms.ts";
import {
  clearSession,
  endSessionWork,
  onSignInEndedElsewhere,
  session,
  setSessionAuth,
  signedOutSignal,
} from "../../src/stores/session.ts";
import { type SignInHold, SignedOutError, holdSignIn } from "../../src/stores/sign-in-hold.ts";
import { clearTimelineHeads } from "../../src/stores/timeline-heads.ts";
import { DM, SAME_PROVIDER, memBackend, reaction } from "./dm-fixtures.ts";
import { E1, E2, type Held, answerUnanswered, drain, heldClient, until } from "./dm-held.ts";

export const HOST = "h.example";
export const ALICE = `alice@${HOST}`;
export const BOB = `bob@${HOST}`;
/** The message the tests act on, as (holder, id): both are on one provider. */
export const M1 = { holder: HOST, id: "m1" } as const;
export const CREATED = "2026-11-27T10:00:00Z";
export const stored = (actor: string, keyId: string): StoredSession => ({
  actor,
  host: HOST,
  keyId,
  handle: "x",
  deviceName: "d",
});
/** This tab's sign-in. */
export const MINE = stored(ALICE, "key_mine");

/** The browser's localStorage, as every tab of it shares it. */
export const storage = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let sentStore: DmSentStore;

/** Puts back the auth controller's teardown, if another test file loaded it. */
let teardownBack: () => void = () => {};

/** Registers the per-test setup and teardown of the sign-in tests in the calling file. */
export function useSignInHarness(): void {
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
}

/** A login, as any tab stores it. */
export const storeLogin = (of: StoredSession) => storage.set(SESSION_KEY, JSON.stringify(of));

/** Sign in in this tab, as the auth controller does. */
export function signIn(of: StoredSession): void {
  storeLogin(of);
  const client = new OfscpClient({ baseUrl: `https://${HOST}`, actor: of.actor });
  setSessionAuth({ client, stored: of });
}

/** Log out in this tab, as the auth controller does. */
export function logOutHere(): void {
  endSessionWork();
  clearDms();
  clearSession();
}

/** Another tab logs out of `of`, and the event of it reaches this tab. */
export async function logOutElsewhere(of: StoredSession): Promise<void> {
  await authLogout(new OfscpClient({ baseUrl: `https://${HOST}` }), of, {
    keyStore: new MemoryKeyStore(),
  });
  globalThis.dispatchEvent(new Event("storage"));
}

/** What a rejected promise rejected with (never an unhandled rejection). */
export const failure = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (err: unknown) => err,
  );

export const message = (text: string, over: Partial<Message> = {}): Message => ({
  id: "m1",
  type: "message",
  author: ALICE,
  content: { mime: "text/plain", text },
  createdAt: CREATED,
  attachments: [],
  metadata: [],
  ...over,
});

export const thread = () =>
  dmThread(DM).map((m) => (m.deletedAt !== undefined ? "deleted" : (m.content.text ?? "")));
export const kept = () =>
  sentStore.list(DM).map((m) => (m.deletedAt !== undefined ? "deleted" : (m.content.text ?? "")));
export const reactors = () => dmReactionsFor(DM, M1).flatMap((g) => g.authors);

export interface Ask {
  client: OfscpClient;
  /** The click's hold, where the caller reads the key before it calls. */
  signIn: SignInHold;
  /** Resolves once the key is read. */
  keyRead: Promise<void>;
}
export interface Action {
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

export const mutation = ({ client, keyRead }: Ask) => ({
  client,
  deliveryClient: keyRead.then(() => null),
  dmId: DM,
  message: { ...message("old"), holder: HOST },
  me: ALICE,
  sentStore,
});
export const send = ({ client, signIn }: Ask) => ({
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
export const reacting = ({ client, signIn }: Ask, has: boolean) => ({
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
export const storedMessage = (): void => {
  upsertDmMessage(DM, { ...message("old"), holder: HOST, mine: true });
  sentStore.append(DM, message("old"));
};
export const failedEcho = (): void => {
  const echo = {
    ...message("hello"),
    id: optimisticId("c1"),
    holder: HOST,
    clientMessageId: "c1",
  };
  addDmOptimistic(DM, echo);
  markDmFailed(DM, "c1");
};

export const SEND: Action = {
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
export const RETRY: Action = {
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
export const EDIT: Action = {
  given: storedMessage,
  run: (ask) => editDm({ ...mutation(ask), text: "new" }),
  accept: [200, message("new", { editedAt: E1 })],
  shown: () => [thread(), kept()],
  before: [["old"], ["old"]],
  done: [["new"], ["new"]],
};
export const DELETE: Action = {
  given: storedMessage,
  run: (ask) => deleteDm(mutation(ask)),
  accept: [204],
  shown: () => [thread(), kept()],
  before: [["old"], ["old"]],
  done: [["deleted"], ["deleted"]],
};
export const REACT: Action = {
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
export const UNREACT: Action = {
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
export const ACTIONS: [string, Action][] = [
  ["send", SEND],
  ["retry", RETRY],
  ["edit", EDIT],
  ["delete", DELETE],
  ["reaction", REACT],
  ["reaction removal", UNREACT],
];

/** Start `action`, its key not read yet. */
export function start(action: Action, client: OfscpClient) {
  let keyRead = (): void => {};
  const read = new Promise<void>((resolve) => {
    keyRead = resolve;
  });
  const failed = failure(action.run({ client, signIn: holdSignIn(), keyRead: read }));
  return { keyRead, failed };
}

/** Wait until the action sent its one request. */
export async function only(requests: Held[]): Promise<Held> {
  await until(() => requests.length > 0);
  const [request] = requests;
  if (!request || requests.length !== 1) throw new Error("not one request");
  return request;
}

/** Start `action` and wait until its request has been sent. */
export async function startSent(action: Action) {
  const { client, requests } = heldClient();
  action.given();
  const { keyRead, failed } = start(action, client);
  keyRead();
  return { request: await only(requests), failed };
}

/** A client that answers its first request `503` + `Retry-After` and the next ones `accept`. */
export function warmingUp(accept: Action["accept"], onWait: () => Promise<void>) {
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

export const ELSEWHERE: [string, () => Promise<void>][] = [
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

/** Open the conversation as the page does; `live` delivers a `dm.message`. */
export async function open(me: string, history: Message[] = []) {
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
