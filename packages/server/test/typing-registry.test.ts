/**
 * The typing registry (`http/ws/typing-registry.ts`): the `stop` announced when
 * an actor's typing ends is the one their most recent start carried, and it is
 * announced once, however the typing ends (§7.1, §7.4).
 */
import { describe, expect, test } from "bun:test";

import { TypingRegistry } from "../src/http/ws/typing-registry.ts";
import { ManualTimers } from "./helpers/manual-timers.ts";

const ACTOR = "alice@a.test";
const SCOPE = "dm_1";
/** Long enough that no timer fires during a test; every test ends its starts. */
const NEVER_MS = 60_000;

describe("TypingRegistry stop announcements", () => {
  test("a refreshing start replaces the announcement of the one before it", () => {
    const registry = new TypingRegistry(new ManualTimers());
    const conn = {};
    const announced: string[] = [];
    registry.start(conn, ACTOR, SCOPE, NEVER_MS, () => announced.push("first"));
    registry.start(conn, ACTOR, SCOPE, NEVER_MS, () => announced.push("refresh"));
    expect(registry.stop(ACTOR, SCOPE)).toBe(true);
    expect(announced).toEqual(["refresh"]);
    expect(registry.stop(ACTOR, SCOPE)).toBe(false);
    expect(announced).toEqual(["refresh"]);
  });

  test("with two connections typing, only the last to close announces, with the most recent start's stop", () => {
    const registry = new TypingRegistry(new ManualTimers());
    const [first, second] = [{}, {}];
    const announced: string[] = [];
    registry.start(first, ACTOR, SCOPE, NEVER_MS, () => announced.push("first"));
    registry.start(second, ACTOR, SCOPE, NEVER_MS, () => announced.push("second"));
    registry.dropConnection(second, ACTOR);
    expect(announced).toEqual([]);
    registry.dropConnection(first, ACTOR);
    expect(announced).toEqual(["second"]);
  });
});
