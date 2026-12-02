/**
 * What a sign-in keeps in the tab (`lib/tab-storage.ts`): its own, and gone at a
 * logout, this tab's or another's.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createDmOutbox } from "../src/components/dms/dm-outbox.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import {
  type TabAccount,
  purgeSignedOut,
  readTabJson,
  tabNames,
  writeTab,
} from "../src/lib/tab-storage.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

const ALICE: TabAccount = { actor: "alice@h.test", host: "h.test", keyId: "k1" };
const AGAIN: TabAccount = { ...ALICE, keyId: "k2" };
const BOB: TabAccount = { ...ALICE, actor: "bob@h.test" };

const shared = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let tab: ReturnType<typeof stubTabStorage>;
beforeEach(() => {
  shared.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => shared.get(k) ?? null,
      setItem: (k: string, v: string) => shared.set(k, v),
      removeItem: (k: string) => shared.delete(k),
    },
  });
  tab = stubTabStorage();
});
afterEach(() => {
  tab.restore();
  clearSession();
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** A tab of this browser logs out of `key`, as `lib/auth.ts` records it. */
const loggedOut = (...keys: TabAccount[]) =>
  shared.set("forumall.signed-out", JSON.stringify(keys.map((k) => `${k.host} ${k.keyId}`)));

test("an entry is its sign-in's: another key or account reads none of it", () => {
  writeTab(ALICE, "x", '"mine"');
  expect(readTabJson(ALICE, "x")).toBe("mine");
  expect([readTabJson(AGAIN, "x"), readTabJson(BOB, "x")]).toEqual([null, null]);
  expect([tabNames(ALICE), tabNames(AGAIN)]).toEqual([["x"], []]);
});

test("names and accounts with the separator in them are kept apart", () => {
  const odd: TabAccount = { actor: "a:b@h.test", host: "h.test:8443", keyId: "k:1" };
  writeTab(odd, "dm-draft:dm_1", '"odd"');
  expect(readTabJson(odd, "dm-draft:dm_1")).toBe("odd");
  expect(readTabJson({ ...odd, keyId: "k" }, "1:dm-draft:dm_1")).toBeNull();
});

describe("a logout", () => {
  test("removes the key's entries, of every account, and only those", () => {
    writeTab(ALICE, "x", "1");
    writeTab({ ...ALICE, actor: "guest@h.test" }, "x", "2");
    writeTab(AGAIN, "x", "3");
    loggedOut(ALICE);
    purgeSignedOut();
    expect(tab.keys().map((k) => k.split(":").slice(2, 5).join(":"))).toEqual([
      "h.test:k2:alice%40h.test",
    ]);
    expect(readTabJson(AGAIN, "x")).toBe(3);
  });

  test("nothing is stored afterwards for that key", () => {
    loggedOut(ALICE);
    writeTab(ALICE, "x", "1");
    expect([readTabJson(ALICE, "x"), tab.keys()]).toEqual([null, []]);
  });

  test("in another tab: seen at its storage event, in storage and in an outbox", () => {
    const outbox = createDmOutbox();
    const key = { account: ALICE, dmId: "dm_b" };
    outbox.update(key, { text: "draft" });
    outbox.update({ ...key, account: AGAIN }, { text: "kept" });
    loggedOut(ALICE);
    expect(outbox.draft(key).text).toBe("draft");
    globalThis.dispatchEvent(new Event("storage"));
    expect(outbox.draft(key).text).toBe("");
    expect(outbox.draft({ ...key, account: AGAIN }).text).toBe("kept");
    expect(tab.keys().length).toBe(1);
  });

  test("an outbox keeps only why a submit failed, not what was written or taken", () => {
    const outbox = createDmOutbox();
    const key = { account: ALICE, dmId: "dm_b" };
    outbox.update(key, { text: "draft" });
    outbox.take(key);
    outbox.update(key, { text: "more", error: "Could not send." });
    loggedOut(ALICE);
    globalThis.dispatchEvent(new Event("storage"));
    expect(outbox.preparing(key)).toBe(false);
    expect(outbox.draft(key)).toEqual({
      text: "",
      uploads: [],
      replyTo: null,
      error: "Could not send.",
    });
    // The message taken before the logout, given back: gone, only why is said.
    outbox.putBack(key, "You signed out before this was sent.", []);
    expect(outbox.draft(key)).toEqual({
      text: "",
      uploads: [],
      replyTo: null,
      error: "You signed out before this was sent.",
    });
    globalThis.dispatchEvent(new Event("storage"));
    expect(outbox.draft(key).error).toBe("You signed out before this was sent.");
    expect(tab.keys()).toEqual([]);
  });

  test("an outbox drops what it set aside too", () => {
    const outbox = createDmOutbox();
    const key = { account: ALICE, dmId: "dm_b" };
    outbox.update(key, { text: "first" });
    const taken = outbox.take(key);
    outbox.update(key, { text: "later" });
    outbox.putBack(key, "no key", taken.uploads);
    expect(outbox.later(key)?.text).toBe("later");
    loggedOut(ALICE);
    globalThis.dispatchEvent(new Event("storage"));
    expect(outbox.later(key)).toBeNull();
    expect(outbox.draft(key)).toMatchObject({ text: "", error: "no key" });
    expect(tab.keys()).toEqual([]);
  });

  test("in this tab: the auth controller removes them once the logout is recorded", async () => {
    // A component, which bun can't compile for Solid: the controller uses one function of it.
    mock.module("../src/components/feed/FollowToggle.tsx", () => ({ resetFollowCache() {} }));
    const { doLogout } = await import("../src/stores/auth-controller.ts");
    setSessionAuth({
      client: new OfscpClient({ baseUrl: "https://h.test" }),
      stored: { ...ALICE, handle: "alice", deviceName: "d" },
    });
    const outbox = createDmOutbox();
    const key = { account: ALICE, dmId: "dm_b" };
    outbox.update(key, { text: "draft" });
    writeTab(AGAIN, "x", "1");
    await doLogout({ keyStore: new MemoryKeyStore() });
    expect(outbox.draft(key).text).toBe("");
    expect(tabNames(ALICE)).toEqual([]);
    expect(tabNames(AGAIN)).toEqual(["x"]);
  });
});
