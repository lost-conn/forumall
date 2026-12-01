/** The client signs as the canonical actor (§2.2), however the provider spelled its guest's. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HEADER } from "@forumall/shared";

import { SESSION_KEY, loadSession, redeemGuest, restore } from "../src/lib/auth.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";

const SPELLINGS = [
  ["guest_x@a.test", "guest_x@a.test"],
  ["guest_x@A.TEST.:443", "guest_x@a.test"],
  ["guest_x@Bücher.test", "guest_x@xn--bcher-kva.test"],
] as const;

const session = { host: "a.test", keyId: "dk_1", handle: "guest_x", deviceName: "d" };
const store = (actor: string) =>
  localStorage.setItem(SESSION_KEY, JSON.stringify({ ...session, actor }));

const storage = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

beforeEach(() => {
  storage.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

for (const [actor, canonical] of SPELLINGS) {
  describe(`an actor spelled ${actor}`, () => {
    test("is signed as the canonical one after a reload", async () => {
      store(actor);
      const keyStore = new MemoryKeyStore();
      await keyStore.setKey("dk_1", btoa("k".repeat(32)));
      const sent: Request[] = [];
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Request(input, init));
        return Response.json({});
      }) as typeof globalThis.fetch;
      const restored = await restore({ keyStore, fetch });
      expect(restored?.session).toEqual({ ...session, actor: canonical });
      await restored?.client.get("/api/me/groups");
      expect(sent.map((r) => r.headers.get(HEADER.ACTOR))).toEqual([canonical]);
    });

    test("is the canonical one from when the guest is created", async () => {
      const answer = { actor, key_id: "dk_2", groupId: "g", profile: { handle: "guest_x" } };
      const fetch = (async () =>
        Response.json(answer, { status: 201 })) as unknown as typeof globalThis.fetch;
      const keyStore = new MemoryKeyStore();
      const input = { host: "a.test", token: "t", deviceName: "d", keyStore, fetch };
      const { client, session: created } = await redeemGuest(input);
      const expected = { ...session, keyId: "dk_2", actor: canonical };
      expect(created).toEqual(expected);
      expect(client.actor).toBe(canonical);
      expect(JSON.parse(localStorage.getItem(SESSION_KEY) ?? "")).toEqual(expected);
    });
  });
}

test("a stored text that is no actor is left as it is", () => {
  store("no actor");
  expect(loadSession()?.actor).toBe("no actor");
});
