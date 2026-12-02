/**
 * Log out closes every socket to another provider BEFORE it waits for the
 * key's revoke ("An operation is its click's"): a command queued on one for its
 * next connection (a channel post while the socket reconnects) is reported
 * undelivered and never written, even if that socket would authenticate while
 * the revoke is pending.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { openRemotePlace } from "../src/lib/channel-place.ts";
import { keyStore } from "../src/lib/key-store.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { remoteLeases, remotePlace } from "../src/stores/channel-places.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";
import { HOME, HOST, ME, clientFor, privateKey, script } from "./helpers/scripted-groups.ts";

const stored = { actor: ME, host: HOME, keyId: "key_1", handle: "alice", deviceName: "dev" };
const REVOKE = `DELETE https://${HOME}/api/auth/device-keys/${stored.keyId}`;
const storage = new Map<string, string>();
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalWebSocket = globalThis.WebSocket;

beforeEach(async () => {
  FakeWebSocket.reset();
  storage.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  await keyStore.setKey(stored.keyId, privateKey);
});
afterEach(async () => {
  remoteLeases.closeAll();
  clearSession();
  await keyStore.remove(stored.keyId);
  globalThis.WebSocket = originalWebSocket;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** A revoke that waits until `release()`; `reached` once it was asked. */
function holdRevoke() {
  let release = (): void => {};
  let reached = (): void => {};
  const asked = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const sent = script({
    [REVOKE]: () =>
      new Promise((resolve) => {
        reached();
        release = () => resolve(new Response(null, { status: 204 }));
      }),
  });
  return { sent, asked, release: () => release() };
}

/** Sign in as alice (stored, as a real sign-in is). */
async function signIn(): Promise<void> {
  storage.set("forumall.session", JSON.stringify(stored));
  setSessionAuth({ client: await clientFor(HOME), stored });
}

/** Queue a channel post on `ws`, which is not connected; whether it was reported undelivered. */
function queuePost(ws: OfscpWsClient): { undelivered: () => boolean } {
  let undelivered = false;
  ws.send(
    "message.create",
    { groupId: "grp_1", channelId: "chn_1", clientMessageId: "c1", type: "message" },
    {
      idempotent: true,
      onUndelivered: () => {
        undelivered = true;
      },
    },
  );
  return { undelivered: () => undelivered };
}

const loggingOut = async () => {
  // A component, which bun can't compile for Solid: the controller uses one function of it.
  mock.module("../src/components/feed/FollowToggle.tsx", () => ({ resetFollowCache() {} }));
  return (await import("../src/stores/auth-controller.ts")).doLogout();
};

describe("logout and the sockets to other providers", () => {
  const leases: [string, (signal: AbortSignal) => Promise<OfscpWsClient>][] = [
    // A view's place: its lease ends with the sign-in.
    ["a view's place", async (signal) => (await remotePlace(HOST, signal)).ws],
    // Any other lease of the tab's shared sockets (one not tied to the sign-in).
    [
      "any other lease",
      async (signal) =>
        (
          await openRemotePlace(
            HOST,
            {
              actor: ME,
              keyId: stored.keyId,
              loadKey: (id) => keyStore.getKey(id),
              leases: remoteLeases,
            },
            signal,
          )
        ).ws,
    ],
  ];
  for (const [what, leaseOf] of leases) {
    test(`${what}: a queued post is never sent once Log out is clicked`, async () => {
      // Signed in over the scripted transport: a client keeps the one it had.
      const revoke = holdRevoke();
      await signIn();
      const ws = await leaseOf(new AbortController().signal);
      // The socket is still connecting: the post waits for its authentication.
      const sock = FakeWebSocket.latest();
      const post = queuePost(ws);

      const out = loggingOut();
      await revoke.asked;
      // Before the revoke is answered: closed, and the post reported undelivered.
      expect(ws.state).toBe("closed");
      await until(() => post.undelivered());
      // The provider would still accept the key: nothing is written regardless.
      sock.open();
      sock.challenge();
      sock.authenticated();
      expect(sock.sent).toEqual([]);

      revoke.release();
      expect(await out).toBe(true);
      expect(remoteLeases.size).toBe(0);
    });
  }

  test("no remote socket is opened for the sign-in once Log out is clicked", async () => {
    const revoke = holdRevoke();
    await signIn();
    const out = loggingOut();
    await revoke.asked;
    expect(await remotePlace(HOST, new AbortController().signal).catch(() => null)).toBeNull();
    expect(FakeWebSocket.instances).toEqual([]);
    revoke.release();
    await out;
  });

  test("a place still reading its key when Log out is clicked opens no socket", async () => {
    const revoke = holdRevoke();
    await signIn();
    // The key read is held: the place is asked for before Log out, answered after.
    let giveKey = (): void => {};
    const keyRead = spyOn(keyStore, "getKey").mockImplementation(
      () =>
        new Promise((resolve) => {
          giveKey = () => resolve(privateKey);
        }),
    );
    try {
      const place = remotePlace(HOST, new AbortController().signal);
      await until(() => keyRead.mock.calls.length > 0);
      const out = loggingOut();
      await revoke.asked;
      giveKey();
      expect(await place.catch(() => null)).toBeNull();
      expect(FakeWebSocket.instances).toEqual([]);
      expect(remoteLeases.size).toBe(0);
      revoke.release();
      await out;
    } finally {
      keyRead.mockRestore();
    }
  });
});
