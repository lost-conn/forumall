import { A } from "@solidjs/router";
import { useQuery, useQueryClient } from "@tanstack/solid-query";
import { type Component, For, Show, createSignal } from "solid-js";
import { remoteGroupPath } from "../../lib/app-paths.ts";
import {
  type RemoteGroup,
  leaveRemoteGroup,
  offersListRemoval,
  removeRemoteGroup,
} from "../../lib/my-groups.ts";
import { isolatedName } from "../../lib/names.ts";
import { groupListSession } from "../../stores/provider-client.ts";
/**
 * The signed-in user's spaces on other providers (spec §5.7 "My groups"), from
 * the membership pointers kept at home: where each one lives, opening it
 * (`RemoteGroupPage`), and leaving it.
 */
import { Name } from "../shared/Name.tsx";
import { groupsKeys, remoteGroupsQuery } from "./queries.ts";
import { ErrorLine, errorMessage } from "./ui.tsx";

export const RemoteGroups: Component = () => {
  const qc = useQueryClient();
  const groups = useQuery(remoteGroupsQuery);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  /** The group, if any, that could not be left but may be taken off the list. */
  const [unleavable, setUnleavable] = createSignal<string | null>(null);

  /** Without the groups found gone, unless a second look finds otherwise. */
  const shown = () => (groups.data ?? []).filter((entry) => entry.standing !== "gone");

  const nameOf = (entry: RemoteGroup) => entry.group?.name ?? entry.ref.groupId;

  const act = async (entry: RemoteGroup, run: () => Promise<void>, failure: string) => {
    setBusy(entry.ref.uri);
    setError(null);
    setUnleavable(null);
    try {
      await run();
    } catch (err) {
      setError(errorMessage(err, failure));
      if (offersListRemoval(err)) setUnleavable(entry.ref.uri);
    } finally {
      setBusy(null);
      void qc.invalidateQueries({ queryKey: groupsKeys.remoteGroups() });
    }
  };

  const leave = async (entry: RemoteGroup) => {
    if (!confirm(`Leave ${isolatedName(nameOf(entry))} on ${entry.ref.authority}?`)) return;
    await act(
      entry,
      () => leaveRemoteGroup(groupListSession(), entry.ref),
      "Could not leave the space.",
    );
  };

  /** Try leaving once more; if that fails too, the user decides, told what it means. */
  const removeFromList = async (entry: RemoteGroup) => {
    const { authority } = entry.ref;
    const question = `${authority} did not confirm that you left ${isolatedName(nameOf(entry))}. You may still be a member, or even its owner, and can't get back to it from here. Remove it from your list anyway?`;
    await act(
      entry,
      async () => {
        await removeRemoteGroup(groupListSession(), entry.ref, () => confirm(question));
      },
      "Could not remove the space from your list.",
    );
  };

  return (
    <Show when={shown().length > 0}>
      <section class="mt-8">
        <h2 class="mb-3 font-display text-lg font-bold tracking-tight">On other providers</h2>
        <ul class="flex flex-col gap-2" data-testid="remote-groups-list">
          <For each={shown()}>
            {(entry) => (
              <li
                class="card-raised flex items-center gap-3"
                data-testid="remote-group-item"
                data-group-uri={entry.ref.uri}
              >
                <span class="min-w-0 flex-1">
                  <A
                    class="block truncate font-display text-sm font-bold tracking-tight hover:text-accent"
                    href={remoteGroupPath(entry.ref.authority, entry.ref.groupId)}
                    data-testid="open-remote-group"
                  >
                    <Name name={nameOf(entry)} />
                  </A>
                  <span class="eyebrow">
                    {entry.ref.authority}
                    <Show when={!entry.group}> (unreachable)</Show>
                  </span>
                </span>
                <Show when={unleavable() === entry.ref.uri}>
                  <button
                    type="button"
                    class="text-sm text-muted hover:text-danger"
                    onClick={() => void removeFromList(entry)}
                    disabled={busy() === entry.ref.uri}
                    data-testid="remove-remote-group"
                  >
                    Remove from list
                  </button>
                </Show>
                <button
                  type="button"
                  class="text-sm text-muted hover:text-danger"
                  onClick={() => void leave(entry)}
                  disabled={busy() === entry.ref.uri}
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
