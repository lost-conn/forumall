/**
 * Helpers for the call suites (`calls-*.test.ts`, §9): a provider booted with
 * `CALLS_ENABLED`, `call` channels, the call commands and the shared Zod
 * checks of what the host emits. Built on `ws-harness.ts` (real `Bun.serve` +
 * `new WebSocket`).
 */
import { expect } from "bun:test";
import {
  type CallSchema,
  CallSnapshotResponseSchema,
  WsCallEndedSchema,
  WsCallJoinedSchema,
  WsCallParticipantSchema,
  WsCallStartedSchema,
  type WsEnvelope,
} from "@forumall/shared";

import type { ManualTimers } from "./manual-timers.ts";
import {
  type BootFn,
  type Booted,
  type Signer,
  type WsClient,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./ws-harness.ts";

/** The env that turns calls on. */
export const CALLS_ON = { CALLS_ENABLED: "true" } as const;

let frameSeq = 0;

/** Send a command and await the frame correlated to it (its ack or `error`). */
export function command(
  client: WsClient,
  type: string,
  data: Record<string, unknown>,
): Promise<WsEnvelope> {
  const id = `cli_${type}_${++frameSeq}`;
  client.send({ id, type, data });
  return client.next((f) => f.correlationId === id);
}

/** `call.join`, expecting `call.joined`: returns the validated session. */
export async function joinCall(
  client: WsClient,
  data: Record<string, unknown>,
): Promise<{ call: ReturnType<typeof CallSchema.parse>; session: string; frame: WsEnvelope }> {
  const frame = await command(client, "call.join", data);
  expect({ type: frame.type, data: frame.data }).toMatchObject({ type: "call.joined" });
  const parsed = WsCallJoinedSchema.parse(frame);
  expect("cursor" in frame).toBe(false);
  return { call: parsed.data.call, session: parsed.data.session, frame };
}

/** The `error` code a command was answered with. */
export async function refusal(
  client: WsClient,
  type: string,
  data: Record<string, unknown>,
): Promise<string> {
  const frame = await command(client, type, data);
  expect(frame.type).toBe("error");
  return (frame.data as { code: string }).code;
}

/** Is `f` a call event (§9.8)? */
export const isCallEvent = (f: WsEnvelope): boolean => f.type.startsWith("call.");

/** The next `call.participant` event on `client` (validated) matching `state`. */
export async function participantEvent(
  client: WsClient,
  state: "joined" | "updated" | "left",
  user?: string,
): Promise<ReturnType<typeof WsCallParticipantSchema.parse>["data"]> {
  const frame = await client.next(
    (f) =>
      f.type === "call.participant" &&
      (f.data as { state: string }).state === state &&
      (user === undefined ||
        (f.data as { participant: { user: string } }).participant.user === user),
  );
  expect("cursor" in frame).toBe(false);
  return WsCallParticipantSchema.parse(frame).data;
}

/** The next `call.started` on `client` (validated). */
export async function startedEvent(client: WsClient) {
  const frame = await client.ofType("call.started");
  expect("cursor" in frame).toBe(false);
  return WsCallStartedSchema.parse(frame).data;
}

/** The next `call.ended` on `client` (validated). */
export async function endedEvent(client: WsClient) {
  const frame = await client.ofType("call.ended");
  expect("cursor" in frame).toBe(false);
  return WsCallEndedSchema.parse(frame).data;
}

/** Create a `call` channel in `groupId` as `owner`. */
export async function makeCallChannel(
  b: Booted,
  owner: Signer,
  groupId: string,
  body: Record<string, unknown> = {},
): Promise<string> {
  const res = await signedReq(b, owner, "POST", `/api/groups/${groupId}/channels`, {
    type: "call",
    name: "voice",
    tier: "public",
    ...body,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** A booted calls provider with a public group, a `call` channel and three users. */
export interface CallWorld {
  readonly b: Booted;
  readonly alice: Signer;
  readonly bob: Signer;
  readonly carol: Signer;
  readonly groupId: string;
  /** A `text` channel of the group. */
  readonly textId: string;
  /** A `call` channel of the group. */
  readonly voiceId: string;
}

/**
 * Boot with calls on and set up {@link CallWorld}: `alice` owns a `public` group
 * holding a `text` and a `call` channel, both `public`, so `bob` and `carol`,
 * who are not members, may read the call channel and so join its call (§9.6).
 */
export async function callWorld(
  boot: BootFn,
  name: string,
  env: Record<string, string> = {},
  timers?: ManualTimers,
): Promise<CallWorld> {
  const b = boot(
    name,
    undefined,
    { ...CALLS_ON, ...env },
    timers !== undefined ? { wsTimers: timers } : undefined,
  );
  const alice = await registerUserWithKey(b, "alice");
  const bob = await registerUserWithKey(b, "bob");
  const carol = await registerUserWithKey(b, "carol");
  const { groupId, channelId: textId } = await makeGroupChannel(b, alice);
  const voiceId = await makeCallChannel(b, alice, groupId);
  return { b, alice, bob, carol, groupId, textId, voiceId };
}

/** Connect and authenticate `who` to the world's provider. */
export function connect(w: CallWorld, who: Signer): Promise<WsClient> {
  return connectAuthenticated(w.b, who);
}

/** Validate a `GET …/call` answer and return it. */
export function snapshotOf(body: unknown) {
  return CallSnapshotResponseSchema.parse(body);
}

/** Wait until `pred` holds (polling), for state the server reaches on its own. */
export async function until(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}
