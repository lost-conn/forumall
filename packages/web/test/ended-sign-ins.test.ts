/**
 * A sign-in a tab of this browser has ended (a logout of its key, a claim or
 * merge of its guest) is never signed in again: not by a restore that still
 * reads it as stored, not by one that adopts it after the end was heard, and no
 * claim or merge is sent for it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SESSION_KEY, type StoredSession, restore, revokeDeviceKey } from "../src/lib/auth.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import { isSignedOut, recordRebound, recordSignOut } from "../src/lib/sign-outs.ts";
import {
  clearSession,
  onSignInEndedElsewhere,
  setSessionAuth,
  signedOutSignal,
} from "../src/stores/session.ts";
import { SignedOutError } from "../src/stores/sign-in-hold.ts";
import { holdUpgrade } from "../src/stores/upgrade-hold.ts";

const SEED = Buffer.alloc(32, 7).toString("base64");
const GUEST: StoredSession = {
  actor: "guest_ab12@providera.test",
  host: "providera.test",
  keyId: "key_g",
  handle: "guest_ab12",
  deviceName: "test",
};

const storage = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let teardownBack: () => void = () => {};
let endedHere = 0;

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
  endedHere = 0;
  teardownBack = onSignInEndedElsewhere(() => {
    endedHere += 1;
  });
});
afterEach(() => {
  clearSession();
  teardownBack();
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

const store = (session: StoredSession) => storage.set(SESSION_KEY, JSON.stringify(session));
const fakeClient = {} as OfscpClient;

for (const [what, end] of [
  ["claimed or merged", recordRebound],
  ["logged out of", recordSignOut],
] as const) {
  test(`a stored sign-in another tab ${what} is not restored, and is left as it is`, async () => {
    const keys = new MemoryKeyStore();
    await keys.setKey(GUEST.keyId, SEED);
    store(GUEST);
    expect(await restore({ keyStore: keys })).not.toBeNull();
    end(GUEST);
    expect(await restore({ keyStore: keys })).toBeNull();
    expect(storage.get(SESSION_KEY)).toBe(JSON.stringify(GUEST));
    expect(await keys.getKey(GUEST.keyId)).toBe(SEED);
  });
}

test("the claimed account, stored with the guest's key, is restored", async () => {
  const keys = new MemoryKeyStore();
  await keys.setKey(GUEST.keyId, SEED);
  recordRebound(GUEST);
  const claimed = { ...GUEST, actor: "carol@providera.test", handle: "carol" };
  store(claimed);
  expect((await restore({ keyStore: keys }))?.session).toEqual(claimed);
});

test("a sign-in adopted after another tab ended it ends at once", async () => {
  recordRebound(GUEST);
  setSessionAuth({ client: fakeClient, stored: GUEST });
  // Nothing here looks at it: adopting it is what ends it.
  await Promise.resolve();
  expect(endedHere).toBe(1);
  expect(signedOutSignal()().aborted).toBe(true);
});

test("a sign-in nobody ended is adopted and stays", async () => {
  setSessionAuth({ client: fakeClient, stored: GUEST });
  expect(signedOutSignal()().aborted).toBe(false);
  await Promise.resolve();
  expect(endedHere).toBe(0);
});

test("a claim for a sign-in another tab ended, unheard here yet, sends nothing", async () => {
  setSessionAuth({ client: fakeClient, stored: GUEST });
  // Recorded by the other tab; this one has had no event of it.
  recordSignOut(GUEST);
  let sent = 0;
  const upgrade = holdUpgrade({ reload: () => {} });
  const answer = upgrade?.send(async () => {
    sent += 1;
    return { actor: "carol@providera.test", keyId: GUEST.keyId };
  });
  expect(await answer?.catch((err: unknown) => err)).toBeInstanceOf(SignedOutError);
  expect(sent).toBe(0);
  expect(storage.get(SESSION_KEY)).toBeUndefined();
});

test("a claim is sent with the held sign-in's client and stores what it became", async () => {
  const client = {} as OfscpClient;
  setSessionAuth({ client, stored: GUEST });
  let reloaded = 0;
  const upgrade = holdUpgrade({
    reload: () => {
      reloaded += 1;
    },
  });
  let usedClient: OfscpClient | null = null;
  await upgrade?.send(async (c) => {
    usedClient = c;
    return { actor: "carol@providera.test", keyId: GUEST.keyId, profile: { handle: "carol" } };
  });
  expect(usedClient === client).toBe(true);
  expect(JSON.parse(storage.get(SESSION_KEY) ?? "null")).toMatchObject({
    actor: "carol@providera.test",
    handle: "carol",
    keyId: GUEST.keyId,
  });
  expect(reloaded).toBe(1);
});

describe("revoking another of the account's keys", () => {
  const OTHER = { ...GUEST, keyId: "key_other" };
  const deleting = (fail: boolean) => {
    const sent: string[] = [];
    const client = {
      async delete(path: string) {
        sent.push(path);
        if (fail) throw new Error("offline");
        return { status: 204, data: undefined };
      },
    } as unknown as OfscpClient;
    return { client, sent };
  };

  for (const storedKey of ["the revoked key", "this tab's key"] as const) {
    test(`ends this browser's sign-ins with it (stored: ${storedKey})`, async () => {
      const keys = new MemoryKeyStore();
      await keys.setKey(OTHER.keyId, SEED);
      await keys.setKey(GUEST.keyId, SEED);
      store(storedKey === "the revoked key" ? OTHER : GUEST);
      const { client, sent } = deleting(false);
      await revokeDeviceKey(client, { host: OTHER.host, keyId: OTHER.keyId }, { keyStore: keys });
      expect(sent).toEqual([`/api/auth/device-keys/${OTHER.keyId}`]);
      expect(isSignedOut(OTHER)).toBe(true);
      expect(isSignedOut(GUEST)).toBe(false);
      expect(await keys.getKey(OTHER.keyId)).toBeNull();
      expect(await keys.getKey(GUEST.keyId)).toBe(SEED);
      const left = storedKey === "the revoked key" ? undefined : JSON.stringify(GUEST);
      expect(storage.get(SESSION_KEY)).toBe(left);
    });
  }

  test("a revoke the provider did not make ends nothing here", async () => {
    const keys = new MemoryKeyStore();
    await keys.setKey(OTHER.keyId, SEED);
    store(OTHER);
    const { client } = deleting(true);
    const revoking = revokeDeviceKey(client, OTHER, { keyStore: keys });
    expect(await revoking.catch((err: Error) => err.message)).toBe("offline");
    expect(isSignedOut(OTHER)).toBe(false);
    expect(await keys.getKey(OTHER.keyId)).toBe(SEED);
    expect(storage.get(SESSION_KEY)).toBe(JSON.stringify(OTHER));
  });
});

test("nobody signed in: nothing to hold", () => {
  expect(holdUpgrade()).toBeNull();
});
