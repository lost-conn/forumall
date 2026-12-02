/**
 * Live sync of the user's group list (spec §5.7 "My groups"). The list itself is
 * cached by solid-query; this store only says when it may have changed, so the
 * components that own the query client can refetch it.
 */
import { WsGroupsUpdatedSchema } from "@forumall/shared";
import { createSignal } from "solid-js";
import type { ListChanges, OwnRemovals } from "../lib/my-groups.ts";
import type { OfscpWsClient } from "../lib/ofscp-ws.ts";
import { RemovalsUnderWay } from "../lib/pointer-removals.ts";

const [groupListRevision, setRevision] = createSignal(0);

/** Grows each time the list may have changed. */
export { groupListRevision };

/** Changes this close together ask for one refetch: each reads every remote group. */
const COALESCE_MS = 250;

/** URIs whose removal by this client has not come back as an event yet. */
const removing = new Set<string>();

/** This client's own pointer removals, which its `groups.updated` need not refetch for. */
export const ownRemovals: OwnRemovals = {
  expect: (uri) => removing.add(uri),
  forget: (uri) => removing.delete(uri),
};

/** This client's pointer removals under way, which a `PUT` of the same pointer waits for. */
export const removalsUnderWay = new RemovalsUnderWay();

let changesSeen = 0;

/**
 * Changes told of on the home connection, counted at once (a refetch is
 * coalesced), and this client's own joins.
 */
export const listChanges: ListChanges = {
  count: () => changesSeen,
  add: () => {
    changesSeen++;
  },
};

/** Whether `event` tells only of this client's own removals; each is told of once. */
function isOwnRemoval(event: unknown): boolean {
  const parsed = WsGroupsUpdatedSchema.safeParse(event);
  if (!parsed.success) return false;
  const { groups, removed } = parsed.data.data;
  // An entry that is (back) in the list: a later removal of it is another one.
  for (const { group } of groups) removing.delete(group);
  const own = removed.map((uri) => removing.delete(uri));
  return groups.length === 0 && own.every(Boolean);
}

/**
 * Follow `groups.updated` on the home connection, and refetch on every
 * (re)connect: an event sent while disconnected is not replayed.
 */
export function installGroupListSync(
  ws: Pick<OfscpWsClient, "on" | "onState">,
  coalesceMs = COALESCE_MS,
): void {
  let pending = false;
  const changed = () => {
    changesSeen++;
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      setRevision((n) => n + 1);
    }, coalesceMs);
  };
  ws.on("groups.updated", (event) => {
    if (!isOwnRemoval(event)) changed();
  });
  ws.onState((state) => {
    if (state !== "connected") return;
    removing.clear();
    changed();
  });
}
