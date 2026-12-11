/**
 * The call store (`stores/call.ts`) and the sign-in: Log out leaves the call
 * the tab is in, on its provider's socket, BEFORE the logout closes that socket
 * (the home one, or the shared socket to another provider), and stops every
 * local track; the next sign-in is shown nothing of it.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { keyStore } from "../src/lib/key-store.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { callView, joinCall } from "../src/stores/call.ts";
import { remoteLeases } from "../src/stores/channel-places.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { callParticipant, callSession, callSnapshot } from "./helpers/fake-call-media.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";
import {
  HOME,
  HOST,
  ME,
  clientFor,
  privateKey,
  resetScript,
  script,
} from "./helpers/scripted-groups.ts";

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
  resetScript();
  remoteLeases.closeAll();
  clearSession();
  await keyStore.remove(stored.keyId);
  globalThis.WebSocket = originalWebSocket;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

const loggingOut = async () => {
  // A component, which bun can't compile for Solid: the controller uses one function of it.
  mock.module("../src/components/feed/FollowToggle.tsx", () => ({ resetFollowCache() {} }));
  return (await import("../src/stores/auth-controller.ts")).doLogout();
};

/** Sign in as alice with a connected home socket. */
async function signIn(): Promise<FakeWebSocket> {
  storage.set("forumall.session", JSON.stringify(stored));
  const ws = new OfscpWsClient({
    host: HOME,
    actor: ME,
    keyId: stored.keyId,
    privateKey,
    url: "ws://fake/api/ws",
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    autoReconnect: false,
  });
  ws.connect().catch(() => undefined);
  const home = FakeWebSocket.latest();
  home.handshake();
  setSessionAuth({ client: await clientFor(HOME), stored, ws });
  return home;
}

/** Answer the call.join written on `sock`. */
function answerJoin(sock: FakeWebSocket): void {
  const join = sock.sent.filter((f) => f.type === "call.join").at(-1);
  if (!join) throw new Error("no call.join");
  sock.serverSend({
    id: "evt_joined",
    type: "call.joined",
    ts: "2026-12-10T12:00:00Z",
    correlationId: join.id,
    data: callSession(
      "cps_me",
      callSnapshot([callParticipant("cps_b", 1), callParticipant("cps_me", 2, { muted: true })]),
    ),
  });
}

describe("Log out leaves the call", () => {
  test("a call on the home provider: call.leave is written before the socket closes", async () => {
    script({ [REVOKE]: () => new Response(null, { status: 204 }) });
    const home = await signIn();
    await joinCall({ host: HOME, groupId: "grp_1", channelId: "chn_voice" });
    answerJoin(home);
    expect(callView().phase).toBe("active");

    await loggingOut();
    expect(home.sentTypes().slice(-1)).toEqual(["call.leave"]);
    expect(home.readyState).toBe(FakeWebSocket.CLOSED);
    expect(callView().phase).toBe("idle");
    expect(callView().ended).toBeNull();
  });

  test("a call on another provider: call.leave goes on that provider's socket first", async () => {
    script({ [REVOKE]: () => new Response(null, { status: 204 }) });
    await signIn();
    const joining = joinCall({ host: HOST, groupId: "grp_9", channelId: "chn_voice" });
    await until(() => FakeWebSocket.instances.length === 2);
    const remote = FakeWebSocket.latest();
    remote.handshake();
    await joining;
    await until(() => remote.sentTypes().includes("call.join"));
    answerJoin(remote);
    expect(callView().target?.host).toBe(HOST);

    await loggingOut();
    expect(remote.sentTypes().slice(-1)).toEqual(["call.leave"]);
    expect(remote.readyState).toBe(FakeWebSocket.CLOSED);
    expect(callView().phase).toBe("idle");
    expect(remoteLeases.size).toBe(0);
  });
});
