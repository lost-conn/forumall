/**
 * Remote channels (§8.5, §7.2): where a channel is reached (`lib/channel-place.ts`),
 * what its messages are kept under, which loaded message a reply's or a
 * reaction's `reference` names (`lib/reply-parent.ts`,
 * `components/chat/thread-index.ts`), and what the caller may do there
 * (`lib/channel-rights.ts`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair, verifyWsAuthenticate } from "@forumall/shared";
import { loadedParent, threadIndex } from "../src/components/chat/thread-index.ts";
import {
  type ChannelPlace,
  openRemotePlace,
  placeKey,
  scopedKey,
} from "../src/lib/channel-place.ts";
import { channelRights } from "../src/lib/channel-rights.ts";
import { heldBy } from "../src/lib/reply-parent.ts";
import { WsLeases } from "../src/lib/ws-leases.ts";
import type { ChatMessage } from "../src/stores/chat.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const HOME = "home.test";
const REMOTE = "remote.test";

describe("store keys (§2.2: an id is unique within its provider only)", () => {
  test("a home object keeps its bare id, a remote one is scoped by its host", () => {
    expect(scopedKey(HOME, "chn_1", HOME)).toBe("chn_1");
    expect(scopedKey("HOME.test:443", "chn_1", HOME)).toBe("chn_1");
    expect(scopedKey(REMOTE, "chn_1", HOME)).toBe(`${REMOTE}/chn_1`);
    expect(scopedKey(REMOTE, "chn_1", HOME)).not.toBe(scopedKey("other.test", "chn_1", HOME));
  });

  test("a place keys its objects the same way", () => {
    const place = (host: string, home: boolean) => ({ host, home }) as ChannelPlace;
    expect(placeKey(place(HOME, true), "grp_1")).toBe("grp_1");
    expect(placeKey(place(REMOTE, false), "grp_1")).toBe(`${REMOTE}/grp_1`);
  });
});

describe("a reference's message (§7.2: parents are keyed by provider and id)", () => {
  const ref = (provider?: string) => ({
    type: "message",
    id: "m_1",
    ...(provider ? { provider } : {}),
  });

  test("no provider, or the holder's own authority in any spelling, is the holder's", () => {
    expect(heldBy(ref(), REMOTE)).toBe("m_1");
    expect(heldBy(ref(REMOTE), REMOTE)).toBe("m_1");
    expect(heldBy(ref(REMOTE), "REMOTE.test:443")).toBe("m_1");
  });

  test("another provider's is none of the holder's; nor is an unusable reference", () => {
    expect(heldBy(ref(HOME), REMOTE)).toBeUndefined();
    expect(heldBy(undefined, REMOTE)).toBeUndefined();
    expect(heldBy({ type: "message" }, REMOTE)).toBeUndefined();
  });

  const msg = (id: string, reference?: object): ChatMessage =>
    ({
      id,
      author: `bob@${REMOTE}`,
      type: reference ? "reply" : "message",
      content: { mime: "text/plain", text: id },
      createdAt: "2026-06-05T00:00:00Z",
      ...(reference ? { reference } : {}),
    }) as ChatMessage;

  test("a reply to another provider's message of the same id is not threaded under it", () => {
    const parent = msg("m_1");
    const own = msg("m_2", ref());
    const named = msg("m_3", ref(REMOTE));
    const foreign = msg("m_4", ref(HOME));
    const index = threadIndex([parent, own, named, foreign], REMOTE);
    expect(index.repliesByParent.get("m_1")?.map((m) => m.id)).toEqual(["m_2", "m_3"]);
    expect([...index.repliesByParent.keys()]).toEqual(["m_1"]);
    expect(loadedParent(own, index, REMOTE)).toBe(parent);
    expect(loadedParent(named, index, REMOTE)).toBe(parent);
    expect(loadedParent(foreign, index, REMOTE)).toBeUndefined();
    expect(loadedParent(parent, index, REMOTE)).toBeUndefined();
  });
});

describe("channel rights (§5.2 exact membership)", () => {
  const group = { permissions: { post: ["member"], moderate: ["mod"] } };

  test("only a member posts; owner always may", () => {
    expect(channelRights(undefined, group, {})).toEqual({
      canPost: false,
      canPostMemo: false,
      canPostArticle: false,
      canModerate: false,
    });
    expect(channelRights("member", group, {})).toEqual({
      canPost: true,
      canPostMemo: true,
      canPostArticle: true,
      canModerate: false,
    });
    expect(channelRights("owner", group, {}).canModerate).toBe(true);
    expect(channelRights("mod", group, {})).toEqual({
      canPost: false,
      canPostMemo: false,
      canPostArticle: false,
      canModerate: true,
    });
  });

  test("a channel's own post:<type> list decides that type, for members only", () => {
    const channel = { permissions: { "post:article": ["mod"] } };
    expect(channelRights("member", group, channel).canPostArticle).toBe(false);
    expect(channelRights("mod", group, channel).canPostArticle).toBe(true);
    expect(channelRights("mod", group, channel).canPostMemo).toBe(false);
    expect(
      channelRights(undefined, { permissions: {} }, { permissions: { "post:memo": [] } }),
    ).toEqual(expect.objectContaining({ canPostMemo: false }));
  });
});

describe("opening a remote place (§8.5)", () => {
  let leases: WsLeases;
  let privateKey: string;
  let publicKey: string;
  beforeEach(async () => {
    FakeWebSocket.reset();
    leases = new WsLeases();
    ({ privateKey, publicKey } = await generateKeyPair());
  });
  afterEach(() => leases.closeAll());

  const deps = () => ({
    actor: `alice@${HOME}`,
    keyId: "key_1",
    loadKey: async () => privateKey,
    leases,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
  });

  test("connects to the channel's provider and authenticates there, for its authority", async () => {
    const lifetime = new AbortController();
    const opening = openRemotePlace("REMOTE.test:443", deps(), lifetime.signal);
    await until(() => FakeWebSocket.instances.length === 1);
    const socket = FakeWebSocket.latest();
    expect(socket.url).toBe(`wss://${REMOTE}/api/ws`);
    socket.open();
    socket.challenge("nonce-r");
    await until(() => socket.sentTypes().includes("authenticate"));
    const auth = socket.sent.find((f) => f.type === "authenticate");
    const data = auth?.data as {
      actor: string;
      keyId: string;
      timestamp: string;
      signature: string;
    };
    expect([data.actor, data.keyId]).toEqual([`alice@${HOME}`, "key_1"]);
    const verify = (authority: string) =>
      verifyWsAuthenticate({ publicKey, authority, challengeNonce: "nonce-r", ...data });
    expect(verify(REMOTE)).toBe(true);
    expect(verify(HOME)).toBe(false);

    // The place is the leased socket, connecting or not: a channel opened on it
    // waits for its own subscription to be in force (`openChannel`).
    const place: ChannelPlace = await opening;
    expect(place.host).toBe(REMOTE);
    expect(place.home).toBe(false);
    expect(place.ws.state).toBe("authenticating");
    socket.authenticated();
    await until(() => place.ws.state === "connected");

    // A second place on the provider shares the socket; the last to end closes it.
    const second = new AbortController();
    const again = await openRemotePlace(REMOTE, deps(), second.signal);
    expect(again.ws === place.ws).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
    lifetime.abort();
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    second.abort();
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });

  test("ended while reading the key, it rejects and leases nothing", async () => {
    const lifetime = new AbortController();
    const opening = openRemotePlace(
      REMOTE,
      {
        ...deps(),
        loadKey: async () => {
          lifetime.abort();
          return privateKey;
        },
      },
      lifetime.signal,
    );
    await expect(opening).rejects.toBeDefined();
    expect(leases.size).toBe(0);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  test("ended while connecting, its socket is closed", async () => {
    const lifetime = new AbortController();
    await openRemotePlace(REMOTE, deps(), lifetime.signal);
    lifetime.abort();
    expect(leases.size).toBe(0);
    expect(FakeWebSocket.latest().readyState).toBe(FakeWebSocket.CLOSED);
  });

  test("without the device key it opens nothing", async () => {
    const opening = openRemotePlace(
      REMOTE,
      { ...deps(), loadKey: async () => null },
      new AbortController().signal,
    );
    await expect(opening).rejects.toThrow("device private key missing");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});
