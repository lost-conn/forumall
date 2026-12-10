/** ICE servers and TURN credentials (§9.4, §9.9): config parsing and the credential format. */
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { WsCallJoinedSchema } from "@forumall/shared";

import { loadConfig } from "../src/config.ts";
import { iceServersFor, turnCredential } from "../src/provider/ice-servers.ts";
import { callWorld, command, connect } from "./helpers/calls.ts";
import { useWsBoot } from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-ice-servers-");
const call = { callId: "call_1", session: "cps_1", user: "alice@localhost:3000" };

describe("config", () => {
  test("defaults to the public STUN server; [] disables; JSON is validated", () => {
    expect(loadConfig({}).iceServers).toEqual([{ urls: "stun:stun.l.google.com:19302" }]);
    expect(loadConfig({ ICE_SERVERS: "[]" }).iceServers).toEqual([]);
    const custom = '[{"urls":["turn:a:3478"],"username":"u","credential":"c"}]';
    expect(loadConfig({ ICE_SERVERS: custom }).iceServers).toEqual([
      { urls: ["turn:a:3478"], username: "u", credential: "c" },
    ]);
    expect(() => loadConfig({ ICE_SERVERS: "{nope" })).toThrow(/ICE_SERVERS/);
    expect(() => loadConfig({ ICE_SERVERS: '[{"nourls":1}]' })).toThrow(/ICE_SERVERS/);
    expect(() => loadConfig({ ICE_SERVERS: '{"urls":"stun:x"}' })).toThrow(/ICE_SERVERS/);
  });

  test("TURN_URLS: comma or JSON, needs TURN_SECRET and turn: URLs", () => {
    const csv = loadConfig({ TURN_URLS: "turn:t:3478, turns:t:5349", TURN_SECRET: "s" });
    expect(csv.turn).toEqual({
      urls: ["turn:t:3478", "turns:t:5349"],
      secret: "s",
      ttlSeconds: 3600,
    });
    const json = loadConfig({ TURN_URLS: '["turn:t"]', TURN_SECRET: "s", TURN_TTL_SECONDS: "60" });
    expect(json.turn).toEqual({ urls: ["turn:t"], secret: "s", ttlSeconds: 60 });
    expect(loadConfig({ TURN_SECRET: "s" }).turn).toBeUndefined();
    expect(() => loadConfig({ TURN_URLS: "turn:t" })).toThrow(/TURN_SECRET/);
    expect(() => loadConfig({ TURN_URLS: "http://t", TURN_SECRET: "s" })).toThrow(/TURN_URLS/);
    expect(() => loadConfig({ TURN_URLS: "[bad", TURN_SECRET: "s" })).toThrow(/TURN_URLS/);
  });

  test("blank values (compose's `${NAME:-}`) read as unset", () => {
    const blank = loadConfig({
      ICE_SERVERS: "",
      TURN_URLS: "",
      TURN_SECRET: "",
      TURN_TTL_SECONDS: "",
    });
    expect(blank.turn).toBeUndefined();
    expect(blank.iceServers).toEqual(loadConfig({}).iceServers);
  });

  test("calls are on by default; CALLS_ENABLED=false turns them off", () => {
    expect(loadConfig({}).callsEnabled).toBe(true);
    expect(loadConfig({ CALLS_ENABLED: "false" }).callsEnabled).toBe(false);
  });

  test("with calls on the WS frame limit fits a 64 KiB signal", () => {
    expect(
      loadConfig({ CALLS_ENABLED: "true", WS_MAX_FRAME_BYTES: "2048" }).wsMaxFrameBytes,
    ).toBeGreaterThan(65_536);
    expect(loadConfig({ CALLS_ENABLED: "false", WS_MAX_FRAME_BYTES: "2048" }).wsMaxFrameBytes).toBe(
      2048,
    );
    expect(() => loadConfig({ CALLS_SIGNAL_MAX_BYTES: "1000" })).toThrow();
  });
});

describe("credentials", () => {
  test("coturn use-auth-secret: username <expiry>:<actor>, credential base64 HMAC-SHA1", () => {
    const config = loadConfig({
      ICE_SERVERS: "[]",
      TURN_URLS: "turn:t:3478",
      TURN_SECRET: "shared-secret",
      TURN_TTL_SECONDS: "600",
    });
    const now = () => 1_700_000_000_500;
    const servers = iceServersFor(config, call, now);
    expect(servers).toHaveLength(1);
    const username = `${1_700_000_000 + 600}:${call.user}`;
    expect(servers[0]).toEqual({
      urls: ["turn:t:3478"],
      username,
      credential: createHmac("sha1", "shared-secret").update(username).digest("base64"),
    });
    expect(turnCredential("shared-secret", call.user, 600, now).username).toBe(username);
  });

  test("static servers come first, TURN appended; no TURN config adds nothing", () => {
    const withTurn = loadConfig({ TURN_URLS: "turn:t", TURN_SECRET: "s" });
    const servers = iceServersFor(withTurn, call, () => 0);
    expect(servers.map((s) => s.urls)).toEqual(["stun:stun.l.google.com:19302", ["turn:t"]]);
    expect(iceServersFor(loadConfig({}), call)).toEqual([{ urls: "stun:stun.l.google.com:19302" }]);
    expect(iceServersFor(loadConfig({ ICE_SERVERS: "[]" }), call)).toEqual([]);
  });
});

describe("call.joined", () => {
  test("carries the configured servers, with a TURN credential for the joiner", async () => {
    const w = await callWorld(boot, "joined", {
      TURN_URLS: "turn:t:3478",
      TURN_SECRET: "k",
    });
    const alice = await connect(w, w.alice);
    const frame = await command(alice, "call.join", { groupId: w.groupId, channelId: w.voiceId });
    const { iceServers } = WsCallJoinedSchema.parse(frame).data;
    expect(iceServers).toHaveLength(2);
    const turn = iceServers[1] as { username: string; credential: string; urls: string[] };
    expect(turn.urls).toEqual(["turn:t:3478"]);
    expect(turn.username).toEndWith(`:${w.alice.actor}`);
    expect(turn.credential).toBe(createHmac("sha1", "k").update(turn.username).digest("base64"));
  });
});
