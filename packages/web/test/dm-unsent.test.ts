/**
 * Sends no answer has confirmed (`dm-unsent.ts`): shown again, with their retry,
 * after a logout or reload emptied the thread.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { resendOf, retrySendDm, sendDm } from "../src/components/dms/dm-send.ts";
import { restoreUnsentDms } from "../src/components/dms/dm-unsent.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { clearDms, dmThread, upsertDmMessage } from "../src/stores/dms.ts";
import { DM, memBackend } from "./helpers/dm-fixtures.ts";
import { CREATED, ME, heldClient, until } from "./helpers/dm-held.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

let tab: ReturnType<typeof stubTabStorage>;
let sentStore: DmSentStore;
let held: ReturnType<typeof heldClient>;
beforeEach(() => {
  clearDms();
  tab = stubTabStorage();
  sentStore = new DmSentStore(ME, memBackend());
  held = heldClient();
});
afterEach(() => tab.restore());

const args = () => ({
  client: held.client,
  dmId: DM,
  me: ME,
  counterparty: "bob@b.test",
  sentStore,
});
const send = async (text = "hi") => {
  const before = held.requests.length;
  const sending = sendDm({ ...args(), text, mime: "text/markdown" }).catch((e: unknown) => e);
  await until(() => held.requests.length === before + 1);
  return { sending, request: held.requests[before] };
};
const answer = { id: "m9", author: ME, content: { text: "hi" }, createdAt: CREATED };
/** As a logout or reload does. */
const lose = () => clearDms();
const restore = () => restoreUnsentDms(ME, DM, sentStore);
const rows = () => dmThread(DM).map((m) => [m.content.text, m.pending, m.failed]);

test("a send out at the reload is back with its retry, under its own id", async () => {
  await send();
  const id = dmThread(DM)[0]?.clientMessageId;
  lose();
  expect(restore()).toBe(true);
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

test.each([
  ["refused", 403, true],
  ["declined", 503, true],
  ["of unknown outcome", 502, undefined],
])("a send %s is kept too", async (_name, status, failed) => {
  const { sending, request } = await send();
  request?.answer(status, { errorCode: status === 503 ? "service_unavailable" : "x" });
  await sending;
  expect(dmThread(DM)[0]?.failed).toBe(failed as true);
  expect(restore()).toBe(false);
  expect(dmThread(DM).length).toBe(1);
  lose();
  expect(restore()).toBe(true);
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
    if (where === "the thread") upsertDmMessage(DM, { ...answer, clientMessageId });
    else sentStore.append(DM, { ...answer, clientMessageId });
    expect(restore()).toBe(false);
    expect(dmThread(DM).some((m) => m.failed)).toBe(false);
    expect(tab.keys()).toEqual([]);
  },
);

test("is another account's and conversation's to see nothing of", async () => {
  await send();
  lose();
  expect(restoreUnsentDms("other@h.example", DM, sentStore)).toBe(false);
  expect(restoreUnsentDms(ME, "dm_other", sentStore)).toBe(false);
});

test("a full local storage does not keep the message from being sent", async () => {
  sentStore.rememberCounterparty = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  const { request } = await send();
  expect(request?.method).toBe("POST");
  expect(rows()).toEqual([["hi", true, undefined]]);
});
