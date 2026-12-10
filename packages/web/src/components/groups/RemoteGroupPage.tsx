/**
 * The screen of one group on another provider (§5.7 "My groups"), reached from
 * the user's list of spaces or right after joining one (`RemoteInvitePage`).
 * The group and its channels are read at the group's own provider, signed as
 * the home actor for that provider's authority (§4.4.2, §8.2); its provider
 * lists only the channels the user may read (§11.3). Each channel opens on its
 * own screen (`RemoteChannelPage`), live over a socket to that provider (§8.5).
 */
import { type Channel, type Group, isCanonicalAuthority } from "@forumall/shared";
import { A, Navigate, useNavigate, useParams } from "@solidjs/router";
import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
} from "solid-js";
import { groupPath, remoteChannelPath, routeParam } from "../../lib/app-paths.ts";
import type { ChannelPlace } from "../../lib/channel-place.ts";
import { callerRole, roleLookup } from "../../lib/channel-rights.ts";
import { fetchGroup, listChannels, listMembers } from "../../lib/groups-api.ts";
import { isHomeHost, placeFor } from "../../stores/channel-places.ts";
import { groupListSession } from "../../stores/provider-client.ts";
import { session } from "../../stores/session.ts";
import { VoiceChannelList } from "../calls/VoiceChannelList.tsx";
import { Name } from "../shared/Name.tsx";
import { errorMessage } from "./ui.tsx";

/** A remote group as the route names it. */
interface RemoteGroupRef {
  readonly host: string;
  readonly groupId: string;
}

export const RemoteGroupPage: Component = () => {
  const params = useParams();
  // Only a canonical authority names a provider here (§2.2), as in the paths
  // this client builds.
  const ref = createMemo<RemoteGroupRef | null>(() => {
    const host = routeParam(params.host);
    const groupId = routeParam(params.groupId);
    if (!host || !groupId || !isCanonicalAuthority(host)) return null;
    return { host, groupId };
  });
  return (
    <Show
      when={ref()}
      keyed
      fallback={
        <p class="p-8 text-sm text-muted" data-testid="remote-group-invalid">
          That space address is not valid.
        </p>
      }
    >
      {(r) => (
        <Show when={!isHomeHost(r.host)} fallback={<Navigate href={groupPath(r.groupId)} />}>
          <RemoteGroup target={r} />
        </Show>
      )}
    </Show>
  );
};

interface Loaded {
  readonly group: Group;
  readonly channels: Channel[];
}

const RemoteGroup: Component<{ target: RemoteGroupRef }> = (props) => {
  const { host, groupId } = props.target;
  const navigate = useNavigate();
  // The page's lifetime: the socket to the provider, leased for the VOICE
  // list's live occupancy (§9.8), ends with it.
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const [loaded] = createResource(async (): Promise<Loaded> => {
    const client = await groupListSession().clientFor(host);
    const [group, channels] = await Promise.all([
      fetchGroup(client, groupId),
      listChannels(client, groupId),
    ]);
    return { group, channels };
  });
  // Read only once ready: reading a resource still loading would suspend the
  // app's boundary, and one that failed throws.
  const ready = (): Loaded | undefined => (loaded.state === "ready" ? loaded() : undefined);

  // The group's channels, re-read after the socket reconnects (call events may
  // have been missed meanwhile).
  const [fresh, setFresh] = createSignal<Channel[] | null>(null);
  const channels = (): Channel[] => fresh() ?? ready()?.channels ?? [];
  const listedChannels = () => channels().filter((c) => c.type !== "call");
  const hasCalls = () => channels().some((c) => c.type === "call");

  // The call channels need the provider's place (its socket) and who the
  // caller and the participants are there (moderation rights, §9.6).
  interface Voice {
    readonly place: ChannelPlace;
    readonly myRole: string | undefined;
    readonly roleOf: (actor: string) => string | undefined;
  }
  const [voice] = createResource(
    () => (hasCalls() ? ready() : undefined),
    async (view): Promise<Voice | null> => {
      try {
        const place = await placeFor(host, lifetime.signal);
        // The list also gives the participants' roles (the subset rule, §5.7).
        const members = await listMembers(place.client, groupId).catch(() => []);
        return {
          place,
          myRole: callerRole(view.group, members, session.actor),
          roleOf: roleLookup(members),
        };
      } catch {
        return null;
      }
    },
  );
  const voiceReady = (): Voice | null | undefined =>
    voice.state === "ready" ? voice() : undefined;
  const reread = (place: ChannelPlace): void => {
    void listChannels(place.client, groupId).then(
      (list) => {
        if (!lifetime.signal.aborted) setFresh(list);
      },
      () => {},
    );
  };

  return (
    <div class="flex-1 overflow-auto" data-testid="remote-group">
      <header class="border-b border-border px-8 py-5">
        <h1 class="text-lg font-semibold tracking-tight" data-testid="remote-group-name">
          <Name name={ready()?.group.name ?? groupId} />
        </h1>
        <p class="mt-0.5 text-sm text-muted">
          on{" "}
          <span class="font-mono text-ink" data-testid="remote-group-host">
            {host}
          </span>
        </p>
      </header>
      <div class="p-8">
        <Switch>
          <Match when={loaded.error}>
            <p class="text-sm text-danger" data-testid="remote-group-error">
              Could not open this space: {errorMessage(loaded.error, "unknown error")}
            </p>
          </Match>
          <Match when={ready()}>
            {(view) => (
              <Show
                when={channels().length > 0}
                fallback={<p class="text-sm text-muted">No channels you can read here.</p>}
              >
                <ul class="flex flex-col gap-2" data-testid="remote-group-channels">
                  <For each={listedChannels()}>
                    {(channel) => (
                      <li>
                        <A
                          class="card-raised block text-sm hover:text-accent"
                          href={remoteChannelPath(host, groupId, channel.id)}
                          data-testid="remote-group-channel"
                          data-channel-id={channel.id}
                        >
                          # <Name name={channel.name ?? channel.id} />
                        </A>
                      </li>
                    )}
                  </For>
                </ul>
                <Show when={voiceReady()}>
                  {(v) => (
                    <div class="mt-4 max-w-sm" data-testid="remote-group-voice">
                      <VoiceChannelList
                        place={v().place}
                        group={view().group}
                        channels={channels()}
                        myRole={v().myRole}
                        roleOf={v().roleOf}
                        openId={null}
                        onOpen={(ch) => navigate(remoteChannelPath(host, groupId, ch.id))}
                        onReconnect={() => reread(v().place)}
                      />
                    </div>
                  )}
                </Show>
              </Show>
            )}
          </Match>
          <Match when={true}>
            <p class="text-sm text-muted" data-testid="remote-group-loading">
              Opening the space…
            </p>
          </Match>
        </Switch>
      </div>
    </div>
  );
};
