/**
 * The call this tab is in (§9), for the UI: ONE at a time, on any provider. A
 * channel call is hosted by the channel's provider (§9.6), so it runs on that
 * provider's place (`channel-places.ts`): the home socket, or the shared socket
 * to a foreign provider, leased for as long as the call is held.
 *
 * The logic is `lib/calls/call-controller.ts`; this module owns the one
 * controller, mirrors its view into a Solid signal ({@link callView}), and ties
 * a call to the sign-in it was joined under: the call is left when that
 * sign-in ends (a logout here, another tab's, a claim or merge), before the
 * logout closes the sockets, and {@link clearCall} ends it as the account's
 * stores are emptied.
 *
 * The UI (`components/calls/*`) reads {@link callView} (phase, target, snapshot and own
 * participant, local tracks, remote tracks by (session, source) with
 * `audible`, peer connection states, `error`, `ended`, incoming `rings` and
 * each conversation's last direct call, `directNotes`) and calls the actions
 * below.
 *
 * Direct calls (§9.7): {@link startDirectCall} rings a DM's other participant
 * at THEIR home provider (the home place for a local one, else a leased socket
 * to theirs, §8.5); rings for this account arrive on the home socket, which
 * {@link watchCallRings} hands to the controller at sign-in.
 */
import { canonicalAuthority } from "@forumall/shared";
import { createSignal } from "solid-js";

import {
  CallController,
  type CallJoinOptions,
  type CallTarget,
  type CallView,
} from "../lib/calls/call-controller.ts";
import { browserMediaDevices } from "../lib/calls/local-media.ts";
import type { ChannelPlace } from "../lib/channel-place.ts";
import { domainOf } from "../lib/federation.ts";
import { clearOccupancy } from "./call-occupancy.ts";
import { placeFor } from "./channel-places.ts";
import { upsertConversation } from "./dms.ts";
import { holdSignIn } from "./sign-in-hold.ts";
import { voiceSettings } from "./voice-settings.ts";

export type { CallJoinOptions, CallTarget, CallView } from "../lib/calls/call-controller.ts";

const controller = new CallController({
  resolvePlace: (host, signal) => placeFor(host, signal),
  mediaDevices: browserMediaDevices,
});

// Push-to-talk is a setting of this browser; it outlives any one call.
controller.setPushToTalk(voiceSettings.pushToTalk);

const [view, setView] = createSignal<CallView>(controller.view, { equals: false });
controller.subscribe(setView);

/** The call this tab holds, as the UI shows it. Reactive. */
export const callView = view;

/**
 * Join `target`'s call, leaving any call held first. Errors land in
 * `callView().error`. "Hide my IP address" (`voiceSettings.relayOnly`) applies
 * unless `options` says otherwise.
 */
export function joinCall(target: CallTarget, options: CallJoinOptions = {}): Promise<void> {
  const withSettings: CallJoinOptions = { relayOnly: voiceSettings.relayOnly, ...options };
  // Taken at the click: the call belongs to the sign-in it was asked under.
  const hold = holdSignIn();
  if (!hold.signal) {
    return controller.join(target, withSettings, AbortSignal.abort());
  }
  return controller.join(target, withSettings, hold.signal);
}

/** The sign-in a call action is asked under: aborted at once when signed out. */
function signInOfClick(): AbortSignal {
  return holdSignIn().signal ?? AbortSignal.abort();
}

/**
 * Ring `peer`, the other participant of the DM `dmId` (§9.7), at their home
 * provider; a video call turns the camera on once they answer. Leaves any call
 * held first.
 */
export function startDirectCall(
  dmId: string,
  peer: string,
  options: { video?: boolean } = {},
): Promise<void> {
  const signIn = signInOfClick();
  // The conversation is listed (and its thread knows who it is with) even
  // before anyone has written in it.
  upsertConversation({ dmId, counterparty: peer });
  return controller.join(
    {
      kind: "direct",
      host: domainOf(peer),
      dmId,
      peer,
      role: "caller",
      video: options.video ?? false,
    },
    { relayOnly: voiceSettings.relayOnly },
    signIn,
  );
}

/** Answer a ring (leaving any call held), the camera on for Accept video. */
export function acceptCallRing(callId: string, options: { video?: boolean } = {}): Promise<void> {
  const signIn = signInOfClick();
  const ring = controller.view.rings.find((r) => r.callId === callId);
  if (ring) upsertConversation({ dmId: ring.dmId, counterparty: ring.from });
  return controller.acceptRing(
    callId,
    { relayOnly: voiceSettings.relayOnly, camera: options.video ?? false },
    signIn,
  );
}

/** Decline a ring: it ends `declined` on every device of this account. */
export function declineCallRing(callId: string): void {
  controller.declineRing(callId);
}

let unwatchRings: (() => void) | null = null;

/**
 * Hear this account's rings on its home socket (called once per sign-in,
 * before the socket connects, so a ring sent at authentication is not missed).
 */
export function watchCallRings(place: ChannelPlace, actor: string): void {
  unwatchRings?.();
  unwatchRings = controller.watchRings(
    { host: canonicalAuthority(place.host), client: place.client, ws: place.ws },
    actor,
  );
}

export function leaveCall(): void {
  controller.leave();
}

export function setCallMuted(muted: boolean): void {
  controller.setMuted(muted);
}

export function setCallDeafened(deafened: boolean): void {
  controller.setDeafened(deafened);
}

export function setCallCamera(on: boolean, deviceId?: string): Promise<void> {
  return controller.setCamera(on, deviceId);
}

export function setCallScreen(on: boolean): Promise<void> {
  return controller.setScreen(on);
}

export function switchCallMicrophone(deviceId: string): Promise<void> {
  return controller.switchMicrophone(deviceId);
}

export function switchCallCamera(deviceId: string): Promise<void> {
  return controller.switchCamera(deviceId);
}

/** Push-to-talk on or off (a setting; `track.enabled` only, no `call.update`). */
export function setCallPushToTalk(on: boolean): void {
  controller.setPushToTalk(on);
}

/** Push-to-talk: the key is held (`true`) or released. Sends nothing to the host. */
export function setCallTalking(talking: boolean): void {
  controller.setTalking(talking);
}

export function dismissCallError(): void {
  controller.dismissError();
}

export function dismissCallEnded(): void {
  controller.dismissEnded();
}

/**
 * End the call as the account's stores are emptied (logout, a sign-in ended
 * elsewhere): it is left (if its socket is still open) and every local track
 * stops. Normally the sign-in's own end has already done it.
 */
export function clearCall(): void {
  controller.endCall("signedOut");
  unwatchRings?.();
  unwatchRings = null;
  // Nothing of it is shown to whoever signs in next.
  controller.dismissEnded();
  controller.dismissError();
  controller.clearNotes();
  clearOccupancy();
}
