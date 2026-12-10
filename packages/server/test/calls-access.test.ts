/**
 * Channel calls and access (§9.1, §9.3, §9.6, §9.8, §11.3), with calls on
 * (`CALLS_ENABLED`) unless a test says otherwise: the §9.3 refusal order,
 * losing access, channel deletion, the channel `call` summary and
 * `GET …/call`, discovery, the flag off, and a remote member joining over a
 * direct WebSocket (§9.1, §8.5). Real `Bun.serve` + `new WebSocket`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthBootstrapResponse,
  CallSchema,
  ChannelSchema,
  ProviderDiscoverySchema,
  generateKeyPair,
  rfc3339Timestamp,
  sign,
  signWsAuthenticate,
} from "@forumall/shared";

import { createChannel } from "../src/provider/channels.ts";
import { createGroup } from "../src/provider/groups.ts";
import { addMember as addMemberRow } from "../src/provider/membership.ts";
import {
  CALLS_ON,
  callWorld,
  command,
  connect,
  endedEvent,
  isCallEvent,
  joinCall,
  makeCallChannel,
  participantEvent,
  refusal,
  snapshotOf,
  startedEvent,
} from "./helpers/calls.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";
import {
  http,
  WsClient,
  addMember,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
  subscribe,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-calls-access-");

describe("call.join refusals, in the §9.3 order, changing nothing", () => {
  test("1. bad_request: a malformed join, a channel and a dmId together, deafened without muted", async () => {
    const w = await callWorld(boot, "refuse-1");
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const bob = await connect(w, w.bob);
    const dmId = `dm_${"a".repeat(64)}`;
    for (const data of [
      {},
      { groupId: w.groupId },
      { groupId: w.groupId, channelId: w.voiceId, dmId },
      { groupId: w.groupId, channelId: w.voiceId, deafened: true },
      { groupId: w.groupId, channelId: w.voiceId, muted: "yes" },
      // step 1 before step 2: a malformed join to a missing channel
      { groupId: w.groupId, channelId: "chn_missing", camera: 1 },
    ]) {
      expect({ data, code: await refusal(bob, "call.join", data) }).toEqual({
        data,
        code: "bad_request",
      });
    }
    expect(w.b.app.__calls.size).toBe(0);
    expect(await observer.noneSent(isCallEvent)).toBe(true);
  });

  test("2. not_found: a missing or unreadable channel, a dmId (no directCalls); bad_request: a text channel", async () => {
    const w = await callWorld(boot, "refuse-2");
    const bob = await connect(w, w.bob);
    // A call channel bob cannot read: inside a private group he is not in.
    const priv = await makeGroupChannel(w.b, w.alice, { group: "private", channel: "private" });
    const hiddenVoice = await makeCallChannel(w.b, w.alice, priv.groupId, { tier: "private" });

    const notFound = [
      { groupId: w.groupId, channelId: "chn_missing" },
      { groupId: "grp_missing", channelId: w.voiceId },
      { groupId: priv.groupId, channelId: hiddenVoice },
      // the channel exists, but in another group than the one named
      { groupId: priv.groupId, channelId: w.voiceId },
      { dmId: `dm_${"a".repeat(64)}`, to: w.alice.actor },
    ];
    for (const data of notFound) {
      expect({ data, code: await refusal(bob, "call.join", data) }).toEqual({
        data,
        code: "not_found",
      });
    }
    expect(await refusal(bob, "call.join", { groupId: w.groupId, channelId: w.textId })).toBe(
      "bad_request",
    );
    expect(w.b.app.__calls.size).toBe(0);
  });

  test("3. forbidden: no call:join, from the channel, then the group; read access by default", async () => {
    const w = await callWorld(boot, "refuse-3");
    addMember(w.b, w.groupId, w.bob, "member");
    const adminsOnly = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { "call:join": ["admin"] },
    });
    const bob = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    const alice = await connect(w, w.alice);
    // The channel lists call:join without bob's role (and carol holds none).
    for (const client of [bob, carol]) {
      expect(
        await refusal(client, "call.join", { groupId: w.groupId, channelId: adminsOnly }),
      ).toBe("forbidden");
    }
    // The owner always passes a list.
    await joinCall(alice, { groupId: w.groupId, channelId: adminsOnly });

    // The group's call:join applies where the channel omits it.
    const groupRes = await signedReq(w.b, w.alice, "PATCH", `/api/groups/${w.groupId}`, {
      permissions: {
        post: ["admin", "member"],
        moderate: ["admin"],
        manage: ["admin"],
        "call:join": ["member"],
      },
    });
    expect(groupRes.status).toBe(200);
    expect(await refusal(carol, "call.join", { groupId: w.groupId, channelId: w.voiceId })).toBe(
      "forbidden",
    );
    await joinCall(bob, { groupId: w.groupId, channelId: w.voiceId });
    expect(w.b.app.__calls.participationOf(w.carol.actor)).toBeUndefined();
  });

  test("4. call_full at maxParticipants, not counting the joiner's own participation; forbidden comes first", async () => {
    const w = await callWorld(boot, "refuse-4", { CALLS_MESH_MAX_PARTICIPANTS: "2" });
    const dave = await registerUserWithKey(w.b, "dave");
    const target = { groupId: w.groupId, channelId: w.voiceId };
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    const a = await joinCall(alice, target);
    expect(a.call.limits.maxParticipants).toBe(2);
    await joinCall(bob, target);
    await participantEvent(alice, "joined", w.bob.actor);

    expect(await refusal(carol, "call.join", target)).toBe("call_full");
    // A participant switching devices is never refused as full (§9.3).
    const bobLaptop = await connect(w, w.bob);
    await joinCall(bobLaptop, target);
    await participantEvent(alice, "left", w.bob.actor);
    await participantEvent(alice, "joined", w.bob.actor);

    // Step 3 before step 4: without call:join a full call answers forbidden.
    const patch = await signedReq(
      w.b,
      w.alice,
      "PATCH",
      `/api/groups/${w.groupId}/channels/${w.voiceId}`,
      { permissions: { "call:join": [] } },
    );
    expect(patch.status).toBe(200);
    // (The PATCH ended bob's participation: he no longer holds call:join.)
    await participantEvent(alice, "left", w.bob.actor);
    const daveClient = await connectAuthenticated(w.b, dave);
    expect(await refusal(daveClient, "call.join", target)).toBe("forbidden");
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants.map((p) => p.user)).toEqual([
      w.alice.actor,
    ]);
  });

  test("5. too_many_requests past the per-actor join rate, after the other checks", async () => {
    const w = await callWorld(boot, "refuse-5", {
      RATE_LIMIT_CALL_JOIN_MAX: "2",
      CALLS_MESH_MAX_PARTICIPANTS: "2",
    });
    const target = { groupId: w.groupId, channelId: w.voiceId };
    const otherVoice = await makeCallChannel(w.b, w.alice, w.groupId, { name: "voice-2" });
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    await joinCall(alice, target);
    await joinCall(alice, target); // a swap: alice's second counted join
    const limited = await command(alice, "call.join", target);
    expect(limited).toMatchObject({
      type: "error",
      data: { code: "too_many_requests", status: 429, details: { retryAfter: expect.any(Number) } },
    });
    // The refused join changed nothing: alice keeps her participation.
    const before = w.b.app.__calls.participationOf(w.alice.actor)?.participant.session;
    expect(before).toBeDefined();
    expect(await refusal(alice, "call.join", target)).toBe("too_many_requests");
    expect(w.b.app.__calls.participationOf(w.alice.actor)?.participant.session).toBe(before);

    // Step 4 before step 5: carol has used up her joins elsewhere, and a full
    // call still answers her call_full, leaving her where she is.
    await joinCall(bob, target);
    await joinCall(carol, { groupId: w.groupId, channelId: otherVoice });
    await joinCall(carol, { groupId: w.groupId, channelId: otherVoice });
    expect(await refusal(carol, "call.join", target)).toBe("call_full");
    expect(await refusal(carol, "call.join", { groupId: w.groupId, channelId: otherVoice })).toBe(
      "too_many_requests",
    );
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.call.channelId).toBe(otherVoice);
  });
});

describe("losing access (§9.3) and channel deletion (§9.8)", () => {
  test("a participant who loses call:join or read access leaves with `access`; the last one ends the call `empty`", async () => {
    const w = await callWorld(boot, "lost-access");
    addMember(w.b, w.groupId, w.bob, "member");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    const target = { groupId: w.groupId, channelId: w.voiceId };
    await joinCall(alice, target);
    await joinCall(bob, target);
    await joinCall(carol, target);
    await participantEvent(alice, "joined", w.carol.actor);

    // call:join for members only: carol, who is no member, holds no listed
    // role and loses it; bob (member) and alice (owner) keep it.
    const path = `/api/groups/${w.groupId}/channels/${w.voiceId}`;
    expect(
      (await signedReq(w.b, w.alice, "PATCH", path, { permissions: { "call:join": ["member"] } }))
        .status,
    ).toBe(200);
    const carolLeft = await participantEvent(alice, "left", w.carol.actor);
    expect(carolLeft.reason).toBe("access");
    expect((await participantEvent(carol, "left", w.carol.actor)).reason).toBe("access");
    expect(w.b.app.__calls.participationOf(w.bob.actor)).toBeDefined();

    // Kicked, bob no longer holds the role call:join lists.
    const kick = await signedReq(
      w.b,
      w.alice,
      "DELETE",
      `/api/groups/${w.groupId}/members/${encodeURIComponent(w.bob.actor)}`,
    );
    expect(kick.status).toBe(204);
    expect((await participantEvent(alice, "left", w.bob.actor)).reason).toBe("access");
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants.map((p) => p.user)).toEqual([
      w.alice.actor,
    ]);

    // The channel going members-only leaves alice (the owner) in the call.
    expect((await signedReq(w.b, w.alice, "PATCH", path, { tier: "group" })).status).toBe(200);
    expect(await alice.noneSent((f) => f.type === "call.ended")).toBe(true);
  });

  test("losing read access to the last participant's channel ends the call `empty`", async () => {
    const w = await callWorld(boot, "lost-read");
    const observer = await connect(w, w.alice);
    await subscribe(observer, w.voiceId);
    const carol = await connect(w, w.carol);
    await joinCall(carol, { groupId: w.groupId, channelId: w.voiceId });
    await startedEvent(observer);
    const path = `/api/groups/${w.groupId}/channels/${w.voiceId}`;
    expect((await signedReq(w.b, w.alice, "PATCH", path, { tier: "group" })).status).toBe(200);
    expect((await participantEvent(observer, "left", w.carol.actor)).reason).toBe("access");
    expect((await participantEvent(carol, "left", w.carol.actor)).reason).toBe("access");
    expect((await endedEvent(observer)).reason).toBe("empty");
    expect(w.b.app.__calls.size).toBe(0);
  });

  test("deleting the channel: every participant `left` (ended), then call.ended `ended` with no endedBy", async () => {
    const w = await callWorld(boot, "delete");
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const target = { groupId: w.groupId, channelId: w.voiceId };
    const { call } = await joinCall(alice, target);
    await joinCall(bob, target);
    await participantEvent(observer, "joined", w.bob.actor);

    const del = await signedReq(
      w.b,
      w.alice,
      "DELETE",
      `/api/groups/${w.groupId}/channels/${w.voiceId}`,
    );
    expect(del.status).toBe(204);
    for (const client of [observer, alice, bob]) {
      const lefts = [
        await participantEvent(client, "left"),
        await participantEvent(client, "left"),
      ];
      expect(lefts.map((e) => e.reason)).toEqual(["ended", "ended"]);
      expect(lefts.map((e) => e.participant.user).sort()).toEqual(
        [w.alice.actor, w.bob.actor].sort(),
      );
      const ended = await endedEvent(client);
      expect(ended).toMatchObject({ callId: call.id, reason: "ended" });
      expect(ended.endedBy).toBeUndefined();
    }
    expect(w.b.app.__calls.size).toBe(0);
    expect(w.b.app.__calls.participationOf(w.alice.actor)).toBeUndefined();
  });
});

describe("the read side (§9.2, §9.6)", () => {
  test("the channel `call` summary and GET …/call follow the call, for an anonymous reader too", async () => {
    const w = await callWorld(boot, "read");
    const channelPath = `/api/groups/${w.groupId}/channels/${w.voiceId}`;
    const anon = async (path: string) => http(w.b, path, { method: "GET" });

    expect(await (await anon(`${channelPath}/call`)).json()).toEqual({ state: "inactive" });
    const idle = ChannelSchema.parse(await (await anon(channelPath)).json());
    expect(idle.call).toEqual({ state: "inactive" });

    const alice = await connect(w, w.alice);
    const { call } = await joinCall(alice, {
      groupId: w.groupId,
      channelId: w.voiceId,
      muted: true,
      camera: true,
    });

    const res = await anon(`${channelPath}/call`);
    expect(res.status).toBe(200);
    const snapshot = CallSchema.parse(snapshotOf(await res.json()));
    expect(snapshot).toEqual(call);

    const signed = await signedReq(w.b, w.bob, "GET", `${channelPath}/call`);
    expect(CallSchema.parse(await signed.json()).id).toBe(call.id);

    const summary = {
      state: "active" as const,
      id: call.id,
      startedAt: call.startedAt,
      participants: [
        { user: w.alice.actor, muted: true, deafened: false, camera: true, screen: false },
      ],
    };
    expect(ChannelSchema.parse(await (await anon(channelPath)).json()).call).toEqual(summary);
    const list = (await (await anon(`/api/groups/${w.groupId}/channels`)).json()) as {
      items: { id: string; call?: unknown }[];
    };
    expect(list.items.find((c) => c.id === w.voiceId)?.call).toEqual(summary);
    expect(list.items.find((c) => c.id === w.textId)?.call).toBeUndefined();

    await command(alice, "call.leave", { call: call.id });
    expect(await (await anon(`${channelPath}/call`)).json()).toEqual({ state: "inactive" });
    expect(ChannelSchema.parse(await (await anon(channelPath)).json()).call).toEqual({
      state: "inactive",
    });
  });

  test("GET …/call is 404 for a text channel, an unreadable channel, a missing one, and with calls off", async () => {
    const w = await callWorld(boot, "read-404");
    const priv = await makeGroupChannel(w.b, w.alice, { group: "private", channel: "private" });
    const hiddenVoice = await makeCallChannel(w.b, w.alice, priv.groupId, { tier: "private" });
    for (const path of [
      `/api/groups/${w.groupId}/channels/${w.textId}/call`,
      `/api/groups/${w.groupId}/channels/chn_missing/call`,
      `/api/groups/${priv.groupId}/channels/${hiddenVoice}/call`,
      `/api/groups/${priv.groupId}/channels/${w.voiceId}/call`,
    ]) {
      const anon = await http(w.b, path, { method: "GET" });
      const signedBob = await signedReq(w.b, w.bob, "GET", path);
      expect({ path, anon: anon.status, bob: signedBob.status }).toEqual({
        path,
        anon: 404,
        bob: 404,
      });
    }
    // The owner reads the private one.
    const own = await signedReq(
      w.b,
      w.alice,
      "GET",
      `/api/groups/${priv.groupId}/channels/${hiddenVoice}/call`,
    );
    expect(await own.json()).toEqual({ state: "inactive" });
  });
});

describe("the CALLS_ENABLED flag (§9.1)", () => {
  test("on: discovery advertises capabilities.calls.mesh, clamped to 8 and 4; no sfu, no directCalls", async () => {
    for (const [env, mesh] of [
      [{}, { maxParticipants: 8, maxVideoTracks: 4 }],
      [
        { CALLS_MESH_MAX_PARTICIPANTS: "20", CALLS_MESH_MAX_VIDEO_TRACKS: "10" },
        { maxParticipants: 8, maxVideoTracks: 4 },
      ],
      [
        { CALLS_MESH_MAX_PARTICIPANTS: "3", CALLS_MESH_MAX_VIDEO_TRACKS: "0" },
        { maxParticipants: 3, maxVideoTracks: 0 },
      ],
    ] as const) {
      const b = boot(
        `disco-${mesh.maxParticipants}-${mesh.maxVideoTracks}-${Object.keys(env).length}`,
        undefined,
        {
          ...CALLS_ON,
          ...env,
        },
      );
      const doc = ProviderDiscoverySchema.parse(
        await (await http(b, "/.well-known/ofscp-provider", { method: "GET" })).json(),
      );
      expect(doc.capabilities.calls).toEqual({ mesh });
    }
  });

  test("off (the default): no capability, call channels 400, call commands unsupported, GET …/call 404", async () => {
    const b = boot("flag-off");
    expect(b.config.callsEnabled).toBe(false);
    const doc = ProviderDiscoverySchema.parse(
      await (await http(b, "/.well-known/ofscp-provider", { method: "GET" })).json(),
    );
    expect(doc.capabilities.calls).toBeUndefined();
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);
    const create = await signedReq(b, alice, "POST", `/api/groups/${groupId}/channels`, {
      type: "call",
    });
    expect(create.status).toBe(400);
    const client = await connectAuthenticated(b, alice);
    for (const [type, data] of [
      ["call.join", { groupId, channelId }],
      ["call.leave", { call: "call_1" }],
    ] as const) {
      expect(await refusal(client, type, data)).toBe("bad_request");
    }
    const get = await http(b, `/api/groups/${groupId}/channels/${channelId}/call`, {
      method: "GET",
    });
    expect(get.status).toBe(404);
  });

  test("on: call.update, call.signal and call.decline stay unsupported (later cards)", async () => {
    const w = await callWorld(boot, "unbuilt");
    const alice = await connect(w, w.alice);
    for (const [type, data] of [
      ["call.update", { call: "call_1", muted: true }],
      ["call.signal", { call: "call_1", to: "cps_1", kind: "ice", candidate: { candidate: "" } }],
      ["call.decline", { call: "call_1" }],
    ] as const) {
      expect(await refusal(alice, type, data)).toBe("bad_request");
    }
  });
});

// ---------------------------------------------------------------------------
// A remote member (§9.1, §8.5): connects straight to the channel's provider.
// ---------------------------------------------------------------------------

describe("a remote member joins over a direct WebSocket (§9.1, §8.5)", () => {
  let tmp = "";
  let fed: Federation | undefined;
  const clients: WsClient[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
    fed?.stop();
    fed = undefined;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  /** Register `handle` on `provider` with a device key, through its app. */
  async function register(app: Federation["a"]["app"], handle: string, domain: string) {
    const reg = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle, password: "correct-horse" }),
    });
    expect(reg.status).toBe(201);
    const { bootstrap_token } = (await reg.json()) as AuthBootstrapResponse;
    const keypair = generateKeyPair();
    const dk = await app.request("/api/auth/device-keys", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bootstrap_token}` },
      body: JSON.stringify({
        public_key: keypair.publicKey,
        algorithm: "Ed25519",
        device_name: "d",
      }),
    });
    expect(dk.status).toBe(201);
    const { key_id } = (await dk.json()) as { key_id: string };
    return { keyId: key_id, privateKey: keypair.privateKey, actor: `${handle}@${domain}` };
  }

  /** Connect to B and authenticate, binding B's authority (§8.5). */
  async function connectToB(
    f: Federation,
    who: { keyId: string; privateKey: string; actor: string },
  ): Promise<WsClient> {
    const client = await WsClient.open(`ws://localhost:${f.b.server.port}/api/ws`);
    clients.push(client);
    const challenge = await client.ofType("auth.challenge");
    const timestamp = rfc3339Timestamp();
    const { signature } = signWsAuthenticate({
      privateKey: who.privateKey,
      authority: f.b.domain,
      challengeNonce: (challenge.data as { nonce: string }).nonce,
      timestamp,
    });
    client.send({
      id: "cli_auth",
      type: "authenticate",
      data: { actor: who.actor, keyId: who.keyId, timestamp, signature },
    });
    await client.ofType("authenticated", 5000);
    return client;
  }

  test("alice@a.test joins a call on b.test; bob sees her join and her leave", async () => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-calls-fed-"));
    fed = startFederation(tmp, { envB: { ...CALLS_ON } });
    const f = fed;
    const alice = await register(f.a.app, "alice", f.a.domain);
    const bob = await register(f.b.app, "bob", f.b.domain);
    const group = createGroup(f.b.db, `owner@${f.b.domain}`, {
      name: "club",
      tier: "public",
      joinPolicy: "open",
    });
    const voice = createChannel(f.b.db, group.id, { type: "call", name: "voice", tier: "group" });
    addMemberRow(f.b.db, group.id, bob.actor, "member");

    // alice joins B's group (§8.2), user-signed for B's authority.
    const path = `/api/groups/${group.id}/channels/${voice.id}/join`;
    const { headers } = sign({ ...alice, authority: f.b.domain, method: "POST", path });
    const joinRes = await fetch(`${f.b.base}${path}`, {
      method: "POST",
      headers: { ...headers, host: f.b.domain },
    });
    expect(joinRes.status).toBe(201);

    const bobWs = await connectToB(f, bob);
    const target = { groupId: group.id, channelId: voice.id };
    const b = await joinCall(bobWs, target);
    await startedEvent(bobWs);

    const aliceWs = await connectToB(f, alice);
    const a = await joinCall(aliceWs, target);
    expect(a.call.id).toBe(b.call.id);
    expect(a.call.participants.map((p) => p.user)).toEqual([bob.actor, alice.actor]);
    const joined = await participantEvent(bobWs, "joined", alice.actor);
    expect(joined.participant.session).toBe(a.session);

    // Kicking the remote member ends her participation with `access` (§9.3).
    const { removeMember } = await import("../src/provider/membership.ts");
    const { revalidateGroupSubscriptions } = await import("../src/provider/access-revocation.ts");
    removeMember(f.b.db, group.id, alice.actor);
    revalidateGroupSubscriptions(f.b.db, f.b.app.__hub, group.id);
    expect((await participantEvent(bobWs, "left", alice.actor)).reason).toBe("access");
    expect((await participantEvent(aliceWs, "left", alice.actor)).reason).toBe("access");
    expect(f.b.app.__calls.callForChannel(voice.id)?.participants.map((p) => p.user)).toEqual([
      bob.actor,
    ]);
  });
});
