/**
 * Typing-indicator tests (spec §7.1 "Typing indicators").
 *
 * Typing is ephemeral WS soft state: a `typing.start` fans out a
 * `channel.typing { state: "start" }` to channel subscribers, a `typing.stop`
 * (or auto-expiry, or disconnect) fans out `state: "stop"`. Nothing is
 * persisted and nothing is replayed on resume.
 *
 * All over a real `Bun.serve` + `new WebSocket`, mirroring `reactions.test.ts`.
 * A short `typingTimeoutMs` keeps the auto-expiry case fast; sockets are closed
 * and the server stopped on teardown so no timer keeps the loop alive.
 *
 * Argon2id cost is reduced (TEST-ONLY) so register stays fast.
 */
import { describe, expect, test } from "bun:test";
import { type WsEnvelope, rfc3339Timestamp } from "@forumall/shared";

import { ManualTimers } from "./helpers/manual-timers.ts";
import {
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  subscribe,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-typing-");

/** The auto-expiry window, on the clock the tests move. */
const TYPING_TIMEOUT_MS = 6_000;

/** Boot with a clock that moves only by `timers.advance`. */
function bootTimed(name: string) {
  const timers = new ManualTimers();
  const env = { TYPING_TIMEOUT_MS: String(TYPING_TIMEOUT_MS) };
  return { b: boot(name, {}, env, { wsTimers: timers }), timers };
}

interface TypingData {
  channelId: string;
  user: string;
  state: "start" | "stop";
}

const isStop = (f: WsEnvelope) =>
  f.type === "channel.typing" && (f.data as TypingData).state === "stop";

// ---------------------------------------------------------------------------
// Tests (§7.1 "Typing indicators")
// ---------------------------------------------------------------------------

describe("WS typing indicators (§7.1)", () => {
  test("typing.start / typing.stop fan out channel.typing to other subscribers", async () => {
    const { b, timers } = bootTimed("ty-start-stop");
    const alice = await registerUserWithKey(b, "alice");
    const { channelId } = await makeGroupChannel(b, alice);
    const bob = await registerUserWithKey(b, "bob");

    const a = await connectAuthenticated(b, alice);
    const bConn = await connectAuthenticated(b, bob);
    await subscribe(a, channelId);
    await subscribe(bConn, channelId);

    a.send({ id: "ty_start", type: "typing.start", ts: rfc3339Timestamp(), data: { channelId } });
    const start = await bConn.ofType("channel.typing");
    const startData = start.data as TypingData;
    expect(startData.channelId).toBe(channelId);
    expect(startData.user).toBe(alice.actor);
    expect(startData.state).toBe("start");

    a.send({ id: "ty_stop", type: "typing.stop", ts: rfc3339Timestamp(), data: { channelId } });
    const stop = await bConn.next(
      (f) => f.type === "channel.typing" && (f.data as TypingData).state === "stop",
    );
    const stopData = stop.data as TypingData;
    expect(stopData.user).toBe(alice.actor);
    expect(stopData.state).toBe("stop");

    a.close();
    bConn.close();
  });

  test("auto-expire: a silent start emits an automatic stop after the timeout", async () => {
    const { b, timers } = bootTimed("ty-expire");
    const alice = await registerUserWithKey(b, "alice");
    const { channelId } = await makeGroupChannel(b, alice);
    const bob = await registerUserWithKey(b, "bob");

    const a = await connectAuthenticated(b, alice);
    const bConn = await connectAuthenticated(b, bob);
    await subscribe(a, channelId);
    await subscribe(bConn, channelId);

    a.send({ id: "ty_start", type: "typing.start", ts: rfc3339Timestamp(), data: { channelId } });
    const start = await bConn.ofType("channel.typing");
    expect((start.data as TypingData).state).toBe("start");

    // No explicit stop from A — the server's auto-expiry must emit one.
    await timers.advance(TYPING_TIMEOUT_MS - 1);
    expect(await bConn.noneSent(isStop)).toBe(true);
    await timers.advance(1);
    const stop = await bConn.next(isStop);
    expect((stop.data as TypingData).user).toBe(alice.actor);
    expect((stop.data as TypingData).state).toBe("stop");

    a.close();
    bConn.close();
  });

  test("a refreshing typing.start resets the auto-expiry timer (no premature stop)", async () => {
    const { b, timers } = bootTimed("ty-refresh");
    const alice = await registerUserWithKey(b, "alice");
    const { channelId } = await makeGroupChannel(b, alice);
    const bob = await registerUserWithKey(b, "bob");

    const a = await connectAuthenticated(b, alice);
    const bConn = await connectAuthenticated(b, bob);
    await subscribe(a, channelId);
    await subscribe(bConn, channelId);

    a.send({ id: "ty_1", type: "typing.start", ts: rfc3339Timestamp(), data: { channelId } });
    const first = await bConn.ofType("channel.typing");
    expect((first.data as TypingData).state).toBe("start");

    // Refresh just before the timeout. The reset must prevent a stop from firing
    // for another full window after the refresh.
    await timers.advance(TYPING_TIMEOUT_MS - 1);
    a.send({ id: "ty_2", type: "typing.start", ts: rfc3339Timestamp(), data: { channelId } });
    await bConn.next(
      (f) => f.type === "channel.typing" && (f.data as TypingData).state === "start",
    );

    // Past the first start's window, up to the last instant of the refreshed one.
    await timers.advance(TYPING_TIMEOUT_MS - 1);
    expect(await bConn.noneSent(isStop)).toBe(true);

    // Eventually it still expires after the refreshed window.
    await timers.advance(1);
    const stop = await bConn.next(isStop);
    expect((stop.data as TypingData).state).toBe("stop");

    a.close();
    bConn.close();
  });

  test("disconnect while typing emits a stop for the dropped user", async () => {
    const { b, timers } = bootTimed("ty-disconnect");
    const alice = await registerUserWithKey(b, "alice");
    const { channelId } = await makeGroupChannel(b, alice);
    const bob = await registerUserWithKey(b, "bob");

    const a = await connectAuthenticated(b, alice);
    const bConn = await connectAuthenticated(b, bob);
    await subscribe(a, channelId);
    await subscribe(bConn, channelId);

    a.send({ id: "ty_start", type: "typing.start", ts: rfc3339Timestamp(), data: { channelId } });
    const start = await bConn.ofType("channel.typing");
    expect((start.data as TypingData).state).toBe("start");

    // A drops its socket — the server must emit a stop for A so the indicator
    // never stays stuck for B.
    a.close();
    const stop = await bConn.next(
      (f) => f.type === "channel.typing" && (f.data as TypingData).state === "stop",
    );
    expect((stop.data as TypingData).user).toBe(alice.actor);
    expect((stop.data as TypingData).state).toBe("stop");

    bConn.close();
  });

  test("typing.start to a channel the actor can't see → not_found as a missing channel (§11.3), no fan-out", async () => {
    const { b, timers } = bootTimed("ty-forbidden");
    const owner = await registerUserWithKey(b, "owner");
    const bob = await registerUserWithKey(b, "bob"); // not a member
    const { channelId } = await makeGroupChannel(b, owner, {
      group: "private",
      channel: "private",
    });

    // Owner subscribes so we can assert NOTHING is fanned out to the channel.
    const ownerConn = await connectAuthenticated(b, owner);
    await subscribe(ownerConn, channelId);

    const bobConn = await connectAuthenticated(b, bob);
    bobConn.send({
      id: "ty_hidden",
      type: "typing.start",
      ts: rfc3339Timestamp(),
      data: { channelId },
    });
    const err = await bobConn.ofType("error");
    expect((err.data as { code: string }).code).toBe("not_found");
    expect((err.data as { status: number }).status).toBe(404);
    expect(err.correlationId).toBe("ty_hidden");

    // No channel.typing reached the channel's legitimate subscriber.
    expect(await ownerConn.noneSent((f) => f.type === "channel.typing")).toBe(true);

    ownerConn.close();
    bobConn.close();
  });
});
