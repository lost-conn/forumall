/**
 * The voice UI's cross-view state (card 7):
 *
 * - Where the voice dock is drawn. A group's channel column hosts it (the
 *   handoff's place for it, `useDockHost`); while no view hosts it (Home, DMs,
 *   Settings…) the app shell draws it floating, so the call stays in reach
 *   whatever the route.
 * - Whether the held call's room is on screen (`useRoomShown`): the floating
 *   dock steps aside for it.
 * - A request to open a channel of a group (`requestChannel`): the dock's
 *   expand button asks the group view to show the call's room, since the
 *   open channel is the group view's own state, not a path.
 */
import { createSignal, onCleanup } from "solid-js";

const [dockHosts, setDockHosts] = createSignal(0);
const [roomsShown, setRoomsShown] = createSignal(0);

/** Whether a view draws the voice dock in place. Reactive. */
export const dockHosted = (): boolean => dockHosts() > 0;

/** Whether the held call's room is on screen. Reactive. */
export const roomShown = (): boolean => roomsShown() > 0;

/** Mark the calling component as the dock's host for as long as it is mounted. */
export function useDockHost(): void {
  setDockHosts((n) => n + 1);
  onCleanup(() => setDockHosts((n) => n - 1));
}

/** Mark the held call's room as shown for as long as the calling component is mounted. */
export function useRoomShown(): void {
  setRoomsShown((n) => n + 1);
  onCleanup(() => setRoomsShown((n) => n - 1));
}

export interface ChannelRequest {
  readonly groupId: string;
  readonly channelId: string;
}

const [channelRequest, setChannelRequest] = createSignal<ChannelRequest | null>(null);

/** The pending request to open a channel. Reactive. */
export const pendingChannelRequest = channelRequest;

/** Ask the group view of `groupId` to open `channelId` (the caller navigates there). */
export function requestChannel(groupId: string, channelId: string): void {
  setChannelRequest({ groupId, channelId });
}

/** The group view has acted on the request. */
export function clearChannelRequest(): void {
  setChannelRequest(null);
}
