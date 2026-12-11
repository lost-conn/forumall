/**
 * Occupancy of the `call` channels a view lists (card 7's sidebar): the pure
 * {@link CallOccupancy} (`lib/calls/call-occupancy.ts`) behind a Solid
 * revision signal, fed by each channel's `call` summary ({@link seedOccupancy})
 * and by the channel's `call.*` events on a subscription a view holds while it
 * lists the channel ({@link watchCallChannels}). Keys are `placeKey`s (the bare
 * id at home, `{host}/{id}` elsewhere).
 */
import type { CallSummary, WsEnvelope } from "@forumall/shared";
import { createSignal } from "solid-js";

import { CallOccupancy, type ChannelOccupancy } from "../lib/calls/call-occupancy.ts";
import { type ChannelPlace, placeKey } from "../lib/channel-place.ts";

const occupancy = new CallOccupancy();
const [revision, setRevision] = createSignal(0);
const bump = (): void => {
  setRevision((r) => r + 1);
};

/** The occupancy of the channel kept under `key`. Reactive. */
export function occupancyOf(key: string): ChannelOccupancy | null {
  revision();
  return occupancy.get(key);
}

/** Replace `key`'s occupancy with its channel's `call` summary. */
export function seedOccupancy(key: string, summary: CallSummary | undefined): void {
  if (occupancy.seed(key, summary)) bump();
}

const [channelNames, setChannelNames] = createSignal<Readonly<Record<string, string>>>({});

/**
 * Remember the name of the call channel kept under `key` (a `placeKey`), so
 * the voice dock can name a call whose channel is not in the home chat store
 * (a remote group's). Views that list or show call channels record them.
 */
export function rememberChannelName(key: string, name: string): void {
  if (channelNames()[key] === name) return;
  setChannelNames((names) => ({ ...names, [key]: name }));
}

/** The remembered name of the channel kept under `key`, if any. Reactive. */
export function channelNameOf(key: string): string | undefined {
  return channelNames()[key];
}

/** Forget every channel's occupancy (the account's stores are emptied). */
export function clearOccupancy(): void {
  occupancy.clear();
  setChannelNames({});
  bump();
}

const CALL_EVENTS = ["call.started", "call.participant", "call.ended"] as const;

/**
 * Follow the calls of `channelIds` (`call` channels of `place`) until `signal`
 * aborts: subscribe to each (one not already subscribed is unsubscribed at the
 * end), apply their `call.*` events, and call `onReconnect` after the socket
 * reconnects, when events may have been missed (the caller re-reads the
 * summaries).
 */
export function watchCallChannels(
  place: ChannelPlace,
  channelIds: readonly string[],
  signal: AbortSignal,
  onReconnect: () => void,
): void {
  if (signal.aborted || channelIds.length === 0) return;
  const { ws } = place;
  const ids = new Set(channelIds);
  const ours = channelIds.filter((id) => !ws.hasSubscription(id));
  const offs: (() => void)[] = [];
  const onEvent = (event: WsEnvelope): void => {
    // `call.started` names its channel inside its call; the others at the top.
    const data = event.data as { channelId?: unknown; call?: { channelId?: unknown } } | undefined;
    const channelId = data?.channelId ?? data?.call?.channelId;
    if (typeof channelId !== "string" || !ids.has(channelId)) return;
    if (occupancy.apply(placeKey(place, channelId), channelId, event)) bump();
  };
  for (const type of CALL_EVENTS) offs.push(ws.on(type, onEvent));
  let wasDown = false;
  offs.push(
    ws.onState((state) => {
      if (state === "connected") {
        if (wasDown) onReconnect();
        wasDown = false;
      } else {
        wasDown = true;
      }
    }),
  );
  if (ours.length > 0) ws.subscribe(ours);
  signal.addEventListener(
    "abort",
    () => {
      for (const off of offs.splice(0)) off();
      // A channel someone else subscribed to meanwhile (e.g. opened in chat)
      // keeps its subscription only if it was theirs first.
      if (ours.length > 0) ws.unsubscribe(ours);
    },
    { once: true },
  );
}
