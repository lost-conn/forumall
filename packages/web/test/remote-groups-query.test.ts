/** The remote-groups query (spec §5.7 "My groups"): departures settle in the background. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/solid-query";
import {
  groupsKeys,
  refetchGroupLists,
  remoteGroupsQuery,
} from "../src/components/groups/queries.ts";
import { keyStore } from "../src/lib/key-store.ts";
import type { RemoteGroup } from "../src/lib/my-groups.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import {
  HOME,
  HOST,
  LIST,
  ME,
  MEMBERSHIP,
  NOT_FOUND,
  clientFor,
  del,
  deletes,
  entry,
  get,
  group,
  listOf,
  privateKey,
  resetScript,
  script,
} from "./helpers/scripted-groups.ts";

const keyId = "key_1";
const KEY = groupsKeys.remoteGroups();
let qc: QueryClient;

beforeEach(async () => {
  qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
  await keyStore.setKey(keyId, privateKey);
});
afterEach(async () => {
  qc.clear();
  await keyStore.remove(keyId);
  clearSession();
  resetScript();
});

/** Sign in over the transport just scripted, and watch the query. */
async function watch() {
  const client = await clientFor(HOME);
  const stored = { actor: ME, host: HOME, keyId, handle: "alice", deviceName: "dev" };
  setSessionAuth({ client, stored });
  const observer = new QueryObserver(qc, remoteGroupsQuery());
  return observer.subscribe(() => undefined);
}
const shown = () =>
  qc.getQueryData<RemoteGroup[]>(KEY)?.map((g) => `${g.ref.groupId} ${g.standing}`);
async function until(what: () => boolean) {
  while (!what()) await Bun.sleep(5);
}
/** Answers held back until `release`. */
function held(answer: () => Response) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { answer: () => gate.then(answer), release: () => release() };
}

test("what is readable is shown before a departure is settled, which then removes it", async () => {
  const second = held(NOT_FOUND);
  const sent = script({
    ...listOf(entry(HOST, "g"), entry(HOST, "ok")),
    [get("ok")]: group("ok", MEMBERSHIP),
    [get("g")]: (n) => (n === 1 ? NOT_FOUND() : second.answer()),
    [del("g")]: 204,
  });
  const stop = await watch();
  await until(() => shown() !== undefined);
  expect(shown()).toEqual(["g gone", "ok kept"]);
  const readAt = qc.getQueryState(KEY)?.dataUpdatedAt;
  await Bun.sleep(5);
  second.release();
  await until(() => shown()?.length === 1);
  expect(shown()).toEqual(["ok kept"]);
  expect(deletes(sent)).toEqual([del("g")]);
  // Settling is not a read of the list.
  expect(qc.getQueryState(KEY)?.dataUpdatedAt).toBe(readAt);
  stop();
});

test("a departure a second look does not bear out is shown", async () => {
  script({
    ...listOf(entry(HOST, "g")),
    [get("g")]: (n) => (n === 1 ? NOT_FOUND() : group("g", MEMBERSHIP)),
  });
  const stop = await watch();
  await until(() => shown()?.[0] === "g kept");
  stop();
});

test("a settled departure does not change the result of a newer read", async () => {
  const second = held(NOT_FOUND);
  const sent = script({
    [LIST]: { groups: [entry(HOST, "g")], metadata: [] },
    [get("g")]: (n) => (n === 1 ? NOT_FOUND() : n === 2 ? second.answer() : group("g", MEMBERSHIP)),
    [del("g")]: 204,
  });
  const stop = await watch();
  await until(() => sent.filter((s) => s === get("g")).length === 2);
  refetchGroupLists(qc);
  await until(() => shown()?.[0] === "g kept");
  second.release();
  await until(() => deletes(sent).length === 1);
  await Bun.sleep(20);
  expect(shown()).toEqual(["g kept"]);
  stop();
});

test("a settled departure does not make a list that is due for a read look fresh", async () => {
  const second = held(NOT_FOUND);
  const sent = script({
    ...listOf(entry(HOST, "g")),
    [get("g")]: (n) => (n === 1 ? NOT_FOUND() : second.answer()),
    [del("g")]: 204,
  });
  const stop = await watch();
  await until(() => sent.filter((s) => s === get("g")).length === 2);
  await qc.invalidateQueries({ queryKey: KEY, refetchType: "none" });
  second.release();
  await until(() => deletes(sent).length === 1);
  await Bun.sleep(20);
  expect(qc.getQueryState(KEY)?.isInvalidated).toBe(true);
  stop();
});

test("a change during the first read is followed by another", async () => {
  const first = held(() => Response.json({ groups: [], metadata: [] }));
  const sent = script({
    [LIST]: (n) =>
      n === 1 ? first.answer() : Response.json({ groups: [entry(HOST, "g")], metadata: [] }),
    [get("g")]: group("g", MEMBERSHIP),
  });
  const stop = await watch();
  await until(() => sent.length === 1);
  refetchGroupLists(qc);
  first.release();
  await until(() => shown()?.length === 1);
  expect(shown()).toEqual(["g kept"]);
  stop();
});
