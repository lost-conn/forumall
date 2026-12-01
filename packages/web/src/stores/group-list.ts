/**
 * Live sync of the user's group list (spec §5.7 "My groups"). The list itself is
 * cached by solid-query; this store only says when it may have changed, so the
 * components that own the query client can refetch it.
 */
import { createSignal } from "solid-js";
import type { OfscpWsClient } from "../lib/ofscp-ws.ts";

const [groupListRevision, setRevision] = createSignal(0);

/** Grows each time the list may have changed. */
export { groupListRevision };

/**
 * Follow `groups.updated` on the home connection, and refetch on every
 * (re)connect: an event sent while disconnected is not replayed.
 */
export function installGroupListSync(ws: Pick<OfscpWsClient, "on" | "onState">): void {
  const bump = () => setRevision((n) => n + 1);
  ws.on("groups.updated", bump);
  ws.onState((state) => {
    if (state === "connected") bump();
  });
}
