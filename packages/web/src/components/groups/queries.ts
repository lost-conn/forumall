/**
 * TanStack solid-query factories for the groups UI (P8).
 *
 * Centralizes the query keys + fetchers so the screens share one cache and
 * invalidation is consistent. Every fetcher resolves the live signing client
 * from the session store at call time (so it always uses the current identity).
 */
import { type QueryClient, useQueryClient } from "@tanstack/solid-query";
import { providerHostsCalls } from "../../lib/calls/call-api.ts";
import { DepartureChecks } from "../../lib/departures.ts";
import {
  fetchGroup,
  fetchMyGroups,
  fetchTiers,
  listChannels,
  listInvites,
  listJoinRequests,
  listMembers,
} from "../../lib/groups-api.ts";
import { type RemoteGroup, fetchRemoteGroups } from "../../lib/my-groups.ts";
import { refetchAfterChange } from "../../lib/refetch.ts";
import { groupListSession } from "../../stores/provider-client.ts";
import { sessionClient } from "../../stores/session.ts";

function client() {
  const c = sessionClient();
  if (!c) throw new Error("not authenticated");
  return c;
}

export const groupsKeys = {
  myGroups: () => ["groups", "mine"] as const,
  remoteGroups: () => ["groups", "remote"] as const,
  group: (id: string) => ["groups", "one", id] as const,
  channels: (id: string) => ["groups", id, "channels"] as const,
  members: (id: string) => ["groups", id, "members"] as const,
  requests: (id: string) => ["groups", id, "requests"] as const,
  invites: (id: string) => ["groups", id, "invites"] as const,
  tiers: () => ["tiers"] as const,
  hostsCalls: (host: string) => ["provider", host, "calls"] as const,
};

export const myGroupsQuery = () => ({
  queryKey: groupsKeys.myGroups(),
  queryFn: () => fetchMyGroups(client()),
});

const departures = new DepartureChecks();

/** The read whose departure checks may still change what is shown. */
let latestRead = 0;

/**
 * Read the remote groups, and check in the background the ones the user seems to
 * have left: that can take long, and must hold up none of the others.
 */
async function loadRemoteGroups(qc: QueryClient): Promise<RemoteGroup[]> {
  const session = groupListSession();
  const read = ++latestRead;
  const groups = await fetchRemoteGroups(session);
  void departures.settle(session, groups).then((settle) => {
    const queryKey = groupsKeys.remoteGroups();
    const state = qc.getQueryState(queryKey);
    // A newer read, made or due, has results of its own.
    if (read !== latestRead || !state || state.isInvalidated) return;
    qc.setQueryData<RemoteGroup[]>(queryKey, (shown) => shown && settle(shown), {
      updatedAt: state.dataUpdatedAt,
    });
  });
  return groups;
}

/** The user's spaces on other providers, read from each one (§5.7 My groups). */
export const remoteGroupsQuery = () => ({
  queryKey: groupsKeys.remoteGroups(),
  queryFn: ({ client: qc }: { client: QueryClient }) => loadRemoteGroups(qc),
});

/** Refetch the user's group list, hosted and remote, after it changed. */
export function refetchGroupLists(qc: QueryClient): void {
  refetchAfterChange(qc, groupsKeys.myGroups());
  refetchAfterChange(qc, groupsKeys.remoteGroups());
}

export const groupQuery = (id: () => string) => ({
  queryKey: groupsKeys.group(id()),
  queryFn: () => fetchGroup(client(), id()),
  enabled: !!id(),
});

export const channelsQuery = (id: () => string) => ({
  queryKey: groupsKeys.channels(id()),
  queryFn: () => listChannels(client(), id()),
  enabled: !!id(),
});

export const membersQuery = (id: () => string, enabled: () => boolean) => ({
  queryKey: groupsKeys.members(id()),
  queryFn: () => listMembers(client(), id()),
  get enabled() {
    return !!id() && enabled();
  },
});

export const requestsQuery = (id: () => string, enabled: () => boolean) => ({
  queryKey: groupsKeys.requests(id()),
  queryFn: () => listJoinRequests(client(), id()),
  get enabled() {
    return !!id() && enabled();
  },
});

export const invitesQuery = (id: () => string, enabled: () => boolean) => ({
  queryKey: groupsKeys.invites(id()),
  queryFn: () => listInvites(client(), id()),
  get enabled() {
    return !!id() && enabled();
  },
});

export const tiersQuery = () => ({
  queryKey: groupsKeys.tiers(),
  queryFn: () => fetchTiers(client()),
  staleTime: 5 * 60_000,
});

/** Whether the provider at `host` hosts calls (`capabilities.calls`, §9.1). */
export const hostsCallsQuery = (host: () => string | null) => ({
  queryKey: groupsKeys.hostsCalls(host() ?? ""),
  queryFn: () => providerHostsCalls(host() ?? ""),
  get enabled() {
    return !!host();
  },
  staleTime: 5 * 60_000,
});

/** Invalidate everything scoped to one group (after a mutation). */
export function useInvalidateGroup() {
  const qc = useQueryClient();
  return (id: string) => {
    qc.invalidateQueries({ queryKey: ["groups", "one", id] });
    qc.invalidateQueries({ queryKey: ["groups", id] });
    qc.invalidateQueries({ queryKey: groupsKeys.myGroups() });
  };
}
