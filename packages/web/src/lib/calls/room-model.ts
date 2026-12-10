/**
 * The voice room's view-model (card 7): what the room, the dock and the
 * sidebar show of the call this tab holds, derived from the call store's
 * {@link CallView} alone. Pure, so the choices are tested without a browser.
 *
 * - **Tiles.** One per participant (its camera, else its avatar), plus one per
 *   screen share. The focused tile is drawn large: a pinned tile, else a
 *   screen share (another participant's before this client's own), else the
 *   first other participant (join order), else this client's own.
 * - **Flags.** Each tile says whether its participant is muted, deafened,
 *   server-muted or server-deafened (§9.5); this client's own tile also shows
 *   its wish at once (a mute is applied before the host answers).
 * - **Federated** participants are homed on another provider than the call's
 *   host (the channel's provider, §9.6).
 * - **Audio.** Every received audio track, with `audible` (§9.5
 *   *Enforcement*: the controller has disabled the track; the `<audio>`
 *   element is muted too).
 */
import { type CallParticipant, canonicalAuthority } from "@forumall/shared";

import { domainOf } from "../federation.ts";
import type { CallView } from "./call-controller.ts";
import type { TrackSource } from "./engine.ts";

/** A participant's state icons (§9.5). */
export interface ParticipantFlags {
  readonly muted: boolean;
  readonly deafened: boolean;
  readonly serverMuted: boolean;
  readonly serverDeafened: boolean;
  readonly camera: boolean;
  readonly screen: boolean;
}

export interface CallTileModel {
  /** `{session}:camera` (the participant) or `{session}:screen` (its screen share). */
  readonly key: string;
  readonly kind: "participant" | "screen";
  readonly session: string;
  readonly user: string;
  /** This client's own participant. */
  readonly self: boolean;
  /** Homed on another provider than the call's host. */
  readonly federated: boolean;
  /** The video to show (camera, or the shared screen); `null` = the avatar. */
  readonly video: MediaStreamTrack | null;
  readonly flags: ParticipantFlags;
  /** Drawn large. */
  readonly focused: boolean;
}

export interface CallRoomModel {
  /** Focused tile first, then the rest in join order. */
  readonly tiles: readonly CallTileModel[];
  readonly focusKey: string | null;
  /** Participants, as connected (self included). */
  readonly connected: number;
  /** Participants homed on another provider than the call's host. */
  readonly federated: number;
}

/** A received audio track to play. */
export interface CallAudioModel {
  readonly key: string;
  readonly session: string;
  readonly source: TrackSource;
  readonly track: MediaStreamTrack;
  readonly audible: boolean;
}

/** Whether `user` is homed on another provider than `host`. */
export function isFederated(user: string, host: string): boolean {
  const domain = domainOf(user);
  return domain !== "" && domain !== canonicalAuthority(host);
}

/** The state icons of `participant`; `self` adds this client's own wish. */
export function participantFlags(
  participant: Pick<
    CallParticipant,
    "muted" | "deafened" | "camera" | "screen" | "serverMuted" | "serverDeafened"
  >,
  wish?: { muted: boolean; deafened: boolean },
): ParticipantFlags {
  const deafened = participant.deafened || (wish?.deafened ?? false);
  return {
    // Deafened implies muted (§9.5).
    muted: participant.muted || deafened || (wish?.muted ?? false),
    deafened,
    serverMuted: participant.serverMuted,
    serverDeafened: participant.serverDeafened,
    camera: participant.camera,
    screen: participant.screen,
  };
}

function remoteTrack(view: CallView, session: string, source: TrackSource) {
  return view.remote.find((r) => r.session === session && r.source === source)?.track ?? null;
}

/** The room's tiles, focus and counts for `view`; `pinned` is a tile key the person chose. */
export function buildRoom(view: CallView, pinned: string | null = null): CallRoomModel {
  const call = view.call;
  const host = view.target?.host ?? "";
  if (!call) return { tiles: [], focusKey: null, connected: 0, federated: 0 };
  const wish = { muted: view.muted, deafened: view.deafened };
  const tiles: Omit<CallTileModel, "focused">[] = [];
  const screens: Omit<CallTileModel, "focused">[] = [];
  for (const p of call.participants) {
    const self = p.session === view.session;
    const flags = participantFlags(p, self ? wish : undefined);
    const federated = isFederated(p.user, host);
    const camera = self ? view.local.camera : remoteTrack(view, p.session, "camera");
    tiles.push({
      key: `${p.session}:camera`,
      kind: "participant",
      session: p.session,
      user: p.user,
      self,
      federated,
      // A camera is shown only while its flag is up (flag before track, §9.5).
      video: self || flags.camera ? camera : null,
      flags,
    });
    const screen = self ? view.local.screen : remoteTrack(view, p.session, "screen");
    if (p.screen && screen) {
      screens.push({
        key: `${p.session}:screen`,
        kind: "screen",
        session: p.session,
        user: p.user,
        self,
        federated,
        video: screen,
        flags,
      });
    }
  }
  const all = [...screens, ...tiles];
  const focusKey =
    (pinned !== null && all.some((t) => t.key === pinned) ? pinned : null) ??
    screens.find((t) => !t.self)?.key ??
    screens[0]?.key ??
    tiles.find((t) => !t.self)?.key ??
    tiles[0]?.key ??
    null;
  const focused = all.find((t) => t.key === focusKey);
  const ordered = [
    ...(focused ? [focused] : []),
    ...screens.filter((t) => t !== focused),
    ...tiles.filter((t) => t !== focused),
  ].map((t) => ({ ...t, focused: t.key === focusKey }));
  return {
    tiles: ordered,
    focusKey,
    connected: call.participants.length,
    federated: call.participants.filter((p) => isFederated(p.user, host)).length,
  };
}

/** Every received audio track, with whether it may be played. */
export function callAudio(view: CallView): CallAudioModel[] {
  return view.remote
    .filter((r) => r.source === "microphone" || r.source === "screenAudio")
    .map((r) => ({
      key: `${r.session}:${r.source}:${r.track.id}`,
      session: r.session,
      source: r.source,
      track: r.track,
      audible: r.audible,
    }));
}

/** What the dock and the room say of the connection. */
export interface CallStatus {
  readonly label: string;
  /** `live`: connected; `pending`: on the way; `trouble`: a peer connection failed. */
  readonly tone: "live" | "pending" | "trouble";
}

export function callStatus(view: CallView): CallStatus {
  switch (view.phase) {
    case "idle":
      return { label: "Not connected", tone: "trouble" };
    case "joining":
      return directCallState(view) === "outgoing"
        ? { label: "Calling…", tone: "pending" }
        : { label: "Connecting…", tone: "pending" };
    case "resuming":
      return { label: "Reconnecting…", tone: "pending" };
    case "moving":
      return { label: "Moving…", tone: "pending" };
  }
  if (directCallState(view) === "outgoing") return { label: "Ringing…", tone: "pending" };
  const states = Object.values(view.connections);
  if (states.some((s) => s === "failed" || s === "disconnected")) {
    return { label: "Connection trouble", tone: "trouble" };
  }
  if (states.some((s) => s === "new" || s === "connecting")) {
    return { label: "Connecting media…", tone: "pending" };
  }
  return { label: "Connected", tone: "live" };
}

/** Elapsed time as the dock shows it: `0:42`, `12:05`, `1:02:03`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Whether `view` holds the call of (`host`, `channelId`). */
export function holdsCallOf(view: CallView, host: string, channelId: string): boolean {
  const target = view.target;
  return (
    view.phase !== "idle" &&
    target !== null &&
    target.kind !== "direct" &&
    target.channelId === channelId &&
    canonicalAuthority(target.host) === canonicalAuthority(host)
  );
}

/**
 * Where a held direct call stands (§9.7): `outgoing` while it rings the other
 * side (joining included), `active` once answered; `null` for no direct call.
 */
export function directCallState(view: CallView): "outgoing" | "active" | null {
  const target = view.target;
  if (view.phase === "idle" || target?.kind !== "direct") return null;
  if (view.phase === "joining") return target.role === "caller" ? "outgoing" : "active";
  return view.call?.state === "ringing" ? "outgoing" : "active";
}

/** Whether `view` holds the direct call of the conversation `dmId`. */
export function holdsDirectCallOf(view: CallView, dmId: string): boolean {
  return view.phase !== "idle" && view.target?.kind === "direct" && view.target.dmId === dmId;
}

/** A stable accent for `user`'s avatar tile (the handoff mixes phosphor, ember and plain). */
export function avatarAccent(user: string): "phosphor" | "ember" | "plain" {
  let h = 0;
  for (let i = 0; i < user.length; i++) h = (h * 31 + user.charCodeAt(i)) >>> 0;
  return (["phosphor", "ember", "plain"] as const)[h % 3] ?? "plain";
}

/** Grid columns for `count` tiles: 1, 2, 3 (focus + a column), else 4 (focus spans 2×2). */
export function gridColumns(count: number): number {
  return count <= 1 ? 1 : count === 2 ? 2 : count === 3 ? 3 : 4;
}
