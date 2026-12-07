/**
 * The caller's DM reaction toggles (`dm-reactions.ts`): ordered per message and
 * key, bounded, shown as pending over the message's reaction set, and never
 * folded into that set by their own answers (§7.1 *Order*): only the
 * provider's `dm.reaction` events and reads change it.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import { DmUnconfirmedError } from "../src/components/dms/dm-errors.ts";
import {
  hasUnsettledDmReaction,
  noteDmReactionEvent,
  toggleDmReaction,
} from "../src/components/dms/dm-reactions.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient, OfscpHttpError } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { dmReactionSetHas } from "../src/stores/dm-reactions.ts";
import {
  addDmReactionAgg,
  clearDms,
  dmReactionsFor,
  removeDmReactionAgg,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import { DM, SAME_PROVIDER, memBackend, reaction } from "./helpers/dm-fixtures.ts";
import { CREATED, HOLDER, type Held, M1, ME, drain, heldClient, until } from "./helpers/dm-held.ts";

let client: OfscpClient;
let requests: Held[];
beforeEach(() => {
  clearDms();
  ({ client, requests } = heldClient());
});

const shows = (key = "heart") =>
  dmReactionsFor(DM, M1).some((g) => g.key === key && g.authors.includes(ME));
const toggle = (extra: Partial<Parameters<typeof toggleDmReaction>[0]> = {}) =>
  toggleDmReaction({
    client,
    dmId: DM,
    messageId: "m1",
    holder: HOLDER,
    messageAuthor: ME,
    me: ME,
    key: "heart",
    has: shows(extra.key),
    ...extra,
  }).catch((e: unknown) => e);
const methods = () => requests.map((r) => r.method);
/**
 * The home socket's `dm.reaction` about the caller's "heart", as the open
 * conversation applies it (`dm-reaction-state.ts`): noted for the toggles,
 * then set in the message's reactions.
 */
const providerEvent = (added: boolean, author = ME): void => {
  noteDmReactionEvent(author, DM, M1, "heart", added);
  if (added) addDmReactionAgg(DM, HOLDER, reaction({ author, key: "heart" }));
  else removeDmReactionAgg(DM, M1, "heart", author);
};

describe("order", () => {
  test("a remove waits for the add before it", async () => {
    const add = toggle();
    const remove = toggle();
    expect(shows()).toBe(false);
    await drain();
    expect(methods()).toEqual(["PUT"]);
    requests[0]?.answer(200, {});
    expect(await add).toBeUndefined();
    expect(shows()).toBe(false);
    await until(() => requests.length === 2);
    expect(methods()).toEqual(["PUT", "DELETE"]);
    requests[1]?.answer(204);
    expect(await remove).toBeUndefined();
    expect(shows()).toBe(false);
    expect(hasUnsettledDmReaction(ME, DM, M1, "heart")).toBe(false);
  });

  test("it is taken at the call, however late the delivery client resolves", async () => {
    let resolve = (_c: null): void => {};
    const first = toggle({
      deliveryClient: new Promise<null>((r) => {
        resolve = r;
      }),
    });
    const second = toggle();
    await drain();
    expect(requests).toEqual([]);
    resolve(null);
    await until(() => requests.length === 1);
    requests[0]?.answer(200, {});
    await until(() => requests.length === 2);
    requests[1]?.answer(204);
    await Promise.all([first, second]);
    expect(methods()).toEqual(["PUT", "DELETE"]);
  });

  test("another key and another message do not wait", async () => {
    const all = [toggle(), toggle({ key: "star" }), toggle({ messageId: "m2", has: false })];
    await until(() => requests.length === 3);
    for (const r of requests) r.answer(200, {});
    await Promise.all(all);
  });

  test("a refused remove shows the set: the add's answer is not in it, its event is", async () => {
    const add = toggle();
    const remove = toggle();
    await until(() => requests.length === 1);
    requests[0]?.answer(200, {});
    await until(() => requests.length === 2);
    requests[1]?.answer(403, { errorCode: "forbidden" });
    expect(await add).toBeUndefined();
    expect(await remove).toBeInstanceOf(OfscpHttpError);
    expect(shows()).toBe(false);
    providerEvent(true);
    expect(shows()).toBe(true);
  });

  test("a confirmed toggle shows until its event reaches the set, then the set rules", async () => {
    const add = toggle();
    await until(() => requests.length === 1);
    requests[0]?.answer(200, {});
    expect(await add).toBeUndefined();
    // Shown, but only as pending: the answer to the PUT is not applied (§7.1).
    expect(shows()).toBe(true);
    expect(dmReactionSetHas(DM, M1, "heart", ME)).toBe(false);
    providerEvent(true);
    expect(dmReactionSetHas(DM, M1, "heart", ME)).toBe(true);
    // The pending display is gone: a later removal shows at once.
    providerEvent(false);
    expect(shows()).toBe(false);
  });
});

describe("the deadline", () => {
  test.each([false, true])(
    "a hung request (reacted: %p) ends as unknown, taken back",
    async (has) => {
      if (has) addDmReactionAgg(DM, HOLDER, reaction({ author: ME, key: "heart" }));
      const err = await toggle({ timeoutMs: 20 });
      expect(err).toBeInstanceOf(DmUnconfirmedError);
      expect(shows()).toBe(has);
      // Toggling again repeats the same request.
      const again = toggle();
      await until(() => requests.length === 2);
      expect(methods()).toEqual(has ? ["DELETE", "DELETE"] : ["PUT", "PUT"]);
      requests[1]?.answer(has ? 204 : 200, has ? undefined : {});
      expect(await again).toBeUndefined();
      expect(shows()).toBe(!has);
    },
  );

  test("requests carry one by default, and a hung one does not hold the next", async () => {
    const first = toggle({ timeoutMs: 20 });
    const second = toggle();
    await until(() => requests.length === 1);
    expect(requests[0]?.signal).toBeDefined();
    expect(await first).toBeInstanceOf(DmUnconfirmedError);
    await until(() => requests.length === 2);
    expect(requests[1]?.signal).toBeDefined();
    requests[1]?.answer(204);
    expect(await second).toBeUndefined();
  });

  test("a lookup that never answers: taken back, unsent", async () => {
    const err = await toggle({ deliveryClient: new Promise<never>(() => {}), timeoutMs: 20 });
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DmUnconfirmedError);
    expect(requests).toEqual([]);
    expect(shows()).toBe(false);
  });
});

describe("the provider's own dm.reaction", () => {
  test("before the failure: the toggle is confirmed", async () => {
    const add = toggle();
    await until(() => requests.length === 1);
    providerEvent(true);
    requests[0]?.answer(500);
    expect(await add).toBeUndefined();
    expect(shows()).toBe(true);
  });

  test("a contrary one, then the failure: shown as the provider has it", async () => {
    const add = toggle();
    await until(() => requests.length === 1);
    providerEvent(false);
    expect(shows()).toBe(true);
    requests[0]?.answer(500);
    expect(await add).toBeInstanceOf(DmUnconfirmedError);
    expect(shows()).toBe(false);
  });

  test("an earlier toggle's event does not confirm a later one", async () => {
    const add = toggle();
    toggle();
    await until(() => requests.length === 1);
    providerEvent(false);
    requests[0]?.answer(200, {});
    await add;
    await until(() => requests.length === 2);
    const third = toggle();
    requests[1]?.answer(500);
    await until(() => requests.length === 3);
    requests[2]?.answer(403, {});
    expect(await third).toBeInstanceOf(OfscpHttpError);
    // Neither the remove nor the third landed for sure: the set shows what
    // the provider's own event said, and the add's answer is no event.
    expect(shows()).toBe(false);
  });

  test("an event of the first toggle does not confirm the third", async () => {
    toggle();
    toggle();
    const third = toggle();
    await until(() => requests.length === 1);
    providerEvent(true);
    requests[0]?.answer(200, {});
    await until(() => requests.length === 2);
    requests[1]?.answer(204);
    await until(() => requests.length === 3);
    requests[2]?.answer(500);
    expect(await third).toBeInstanceOf(DmUnconfirmedError);
    // The remove's answer is no event: the set has what the first's event set.
    expect(shows()).toBe(true);
  });

  test("with nothing unsettled an event is simply the set's", () => {
    providerEvent(true);
    expect(shows()).toBe(true);
    expect(hasUnsettledDmReaction(ME, DM, M1, "heart")).toBe(false);
  });

  test("the open conversation routes them, and only the user's own", async () => {
    const handlers = new Map<string, (e: unknown) => void>();
    const ws = {
      on: (type: string, fn: (e: unknown) => void) => {
        handlers.set(type, fn);
        return () => {};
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
    // bob's message, which my provider holds (§7.4), as the page will show it.
    upsertDmMessage(DM, {
      id: "m1",
      holder: HOLDER,
      author: "bob@h.example",
      content: { text: "x" },
      createdAt: CREATED,
    });
    const page = { id: "m1", author: "bob@h.example", content: {}, createdAt: CREATED };
    let answerPage = (): void => {};
    const home = new OfscpClient({
      baseUrl: "https://h",
      fetch: (() =>
        new Promise((r) => {
          answerPage = () =>
            r(
              Response.json({
                items: [{ ...page, reactions: [reaction({ author: ME, key: "heart" })] }],
                page: {},
              }),
            );
        })) as unknown as typeof fetch,
    });
    const opened = openConversation({
      client: home,
      ws,
      dmId: DM,
      me: ME,
      counterparty: "bob@h.example",
      sentStore: new DmSentStore(ME, memBackend()),
      ...SAME_PROVIDER,
    });
    addDmReactionAgg(DM, HOLDER, reaction({ author: ME, key: "heart" }));
    const remove = toggle({ messageAuthor: "bob@h.example" });
    await until(() => requests.length === 1);
    answerPage();
    await opened;
    expect(shows()).toBe(false);
    const event = (author: string) =>
      handlers.get("dm.reaction")?.({
        type: "dm.reaction",
        data: {
          dmId: DM,
          messageId: "m1",
          state: "added",
          reaction: reaction({ author, key: "heart" }),
        },
      });
    event(ME);
    expect(shows()).toBe(false);
    event("bob@h.example");
    expect(dmReactionsFor(DM, M1)[0]?.authors).toEqual(["bob@h.example"]);
    requests[0]?.answer(500);
    expect(await remove).toBeInstanceOf(DmUnconfirmedError);
    expect(shows()).toBe(true);
  });
});

test("another account's hung toggle of it holds up and decides nothing", async () => {
  const bob = "bob@h.example";
  const alices = toggle();
  await until(() => requests.length === 1);
  clearDms();
  expect(hasUnsettledDmReaction(bob, DM, M1, "heart")).toBe(false);
  const bobs = toggle({ me: bob, has: false });
  await until(() => requests.length === 2);
  requests[0]?.answer(200, {});
  await alices;
  requests[1]?.answer(403, { errorCode: "forbidden" });
  await bobs;
  expect(dmReactionsFor(DM, M1).some((g) => g.authors.includes(bob))).toBe(false);
});
