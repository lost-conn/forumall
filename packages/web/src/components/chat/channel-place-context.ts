/**
 * The open channel's place (`lib/channel-place.ts`), for everything a channel
 * view renders: its rows, composer and reading pane read and write through the
 * channel's own provider (§8.5), never the home session's socket by default.
 */
import { createContext, useContext } from "solid-js";
import type { ChannelPlace } from "../../lib/channel-place.ts";

export const ChannelPlaceContext = createContext<ChannelPlace>();

/** The place of the channel view this is rendered in. */
export function useChannelPlace(): ChannelPlace {
  const place = useContext(ChannelPlaceContext);
  if (!place) throw new Error("useChannelPlace: not inside a channel view");
  return place;
}
