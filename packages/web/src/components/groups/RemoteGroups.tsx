/**
 * The signed-in user's spaces on other providers (spec §5.7 "My groups"), from
 * the membership pointers kept at home: where each one lives, and leaving it.
 */
import { useQuery, useQueryClient } from "@tanstack/solid-query";
import { type Component, For, Show, createSignal } from "solid-js";
import { type RemoteGroup, leaveRemoteGroup } from "../../lib/my-groups.ts";
import { clientForProvider } from "../../stores/provider-client.ts";
import { sessionClient } from "../../stores/session.ts";
import { groupsKeys, remoteGroupsQuery } from "./queries.ts";
import { ErrorLine, errorMessage } from "./ui.tsx";

export const RemoteGroups: Component = () => {
  const qc = useQueryClient();
  const groups = useQuery(remoteGroupsQuery);
  const [leaving, setLeaving] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  const nameOf = (entry: RemoteGroup) => entry.group?.name ?? entry.ref.groupId;

  const leave = async (entry: RemoteGroup) => {
    if (!confirm(`Leave "${nameOf(entry)}" on ${entry.ref.authority}?`)) return;
    setLeaving(entry.ref.uri);
    setError(null);
    try {
      const client = sessionClient();
      if (!client) throw new Error("not authenticated");
      await leaveRemoteGroup(client, clientForProvider, entry.ref);
    } catch (err) {
      setError(errorMessage(err, "Could not leave the space."));
    } finally {
      setLeaving(null);
      void qc.invalidateQueries({ queryKey: groupsKeys.remoteGroups() });
    }
  };

  return (
    <Show when={(groups.data ?? []).length > 0}>
      <section class="mt-8">
        <h2 class="mb-3 font-display text-lg font-bold tracking-tight">On other providers</h2>
        <ul class="flex flex-col gap-2" data-testid="remote-groups-list">
          <For each={groups.data ?? []}>
            {(entry) => (
              <li
                class="card-raised flex items-center gap-3"
                data-testid="remote-group-item"
                data-group-uri={entry.ref.uri}
              >
                <span class="min-w-0 flex-1">
                  <span class="block truncate font-display text-sm font-bold tracking-tight">
                    {nameOf(entry)}
                  </span>
                  <span class="eyebrow">
                    {entry.ref.authority}
                    <Show when={!entry.group}> (unreachable)</Show>
                  </span>
                </span>
                <button
                  type="button"
                  class="text-sm text-muted hover:text-danger"
                  onClick={() => void leave(entry)}
                  disabled={leaving() === entry.ref.uri}
                  data-testid="leave-remote-group"
                >
                  Leave
                </button>
              </li>
            )}
          </For>
        </ul>
        <ErrorLine message={error()} testid="remote-groups-error" />
      </section>
    </Show>
  );
};
