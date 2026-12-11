/**
 * The screen of one channel on another provider (§8.5), reached from a remote
 * channel the client already shows (a followed one in the home feed, or one of
 * a remote group's channels, `RemoteGroupPage`). The
 * channel is read and written at its own provider: history over REST signed
 * for that provider's authority, and the real-time socket to it — not to the
 * user's home provider — authenticated there by the §7.1 handshake with the
 * home device key (`stores/channel-places.ts`). Attachments are still uploaded
 * home, with the channel's provider as their `target` (§5.8).
 *
 * What the user may do follows their membership of the channel's group on that
 * provider (`Group.membership`, §5.5, else the member list); joining a remote
 * group is not offered here.
 */
import { type Channel, type Group, isCanonicalAuthority } from "@forumall/shared";
import { A, Navigate, useNavigate, useParams } from "@solidjs/router";
import {
  type Component,
  Match,
  Show,
  Switch,
  createMemo,
  createResource,
  onCleanup,
} from "solid-js";
import { groupPath, remoteGroupPath, routeParam } from "../../lib/app-paths.ts";
import { type ChannelPlace, placeKey } from "../../lib/channel-place.ts";
import { callerRole, channelRights, roleLookup } from "../../lib/channel-rights.ts";
import { fetchChannel, fetchGroup, listChannels, listMembers } from "../../lib/groups-api.ts";
import { seedOccupancy, watchCallChannels } from "../../stores/call-occupancy.ts";
import { isHomeHost, placeFor } from "../../stores/channel-places.ts";
import { session } from "../../stores/session.ts";
import { CallRoom } from "../calls/CallRoom.tsx";
import { errorMessage } from "../groups/ui.tsx";
import { Name } from "../shared/Name.tsx";
import { ChatView } from "./ChatView.tsx";

/** A remote channel as the route names it. */
interface RemoteChannelRef {
  readonly host: string;
  readonly groupId: string;
  readonly channelId: string;
}

export const RemoteChannelPage: Component = () => {
  const params = useParams();
  // Only a canonical authority names a provider here (§2.2): the paths this
  // client builds carry one, so anything else names no screen.
  const ref = createMemo<RemoteChannelRef | null>(() => {
    const host = routeParam(params.host);
    const groupId = routeParam(params.groupId);
    const channelId = routeParam(params.channelId);
    if (!host || !groupId || !channelId || !isCanonicalAuthority(host)) return null;
    return { host, groupId, channelId };
  });
  return (
    <Show
      when={ref()}
      keyed
      fallback={
        <p class="p-8 text-sm text-muted" data-testid="remote-channel-invalid">
          That channel address is not valid.
        </p>
      }
    >
      {(r) => (
        <Show when={!isHomeHost(r.host)} fallback={<Navigate href={groupPath(r.groupId)} />}>
          <RemoteChannel target={r} />
        </Show>
      )}
    </Show>
  );
};

/** What the screen shows once the channel's provider has answered. */
interface Loaded {
  readonly place: ChannelPlace;
  readonly channel: Channel;
  readonly group: Group;
  readonly role: string | undefined;
  /** A `call` channel's room needs the group's channels (move targets) and member roles. */
  readonly calls: {
    readonly channels: readonly Channel[];
    readonly roleOf: (actor: string) => string | undefined;
  } | null;
}

const RemoteChannel: Component<{ target: RemoteChannelRef }> = (props) => {
  const { host, groupId, channelId } = props.target;
  const navigate = useNavigate();
  // The screen's lifetime: the socket to the provider is leased until it ends.
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());

  const [loaded] = createResource(async (): Promise<Loaded> => {
    try {
      const place = await placeFor(host, lifetime.signal);
      const [channel, group] = await Promise.all([
        fetchChannel(place.client, groupId, channelId),
        fetchGroup(place.client, groupId),
      ]);
      if (channel.type === "call") {
        // A call channel is shown as its room (§9.6): who is in it comes from
        // its summary and this provider's `call.*` events (§9.8).
        const [channels, members] = await Promise.all([
          listChannels(place.client, groupId).catch(() => [channel]),
          listMembers(place.client, groupId).catch(() => []),
        ]);
        seedOccupancy(placeKey(place, channel.id), channel.call);
        watchCallChannels(place, [channel.id], lifetime.signal, () => {
          void fetchChannel(place.client, groupId, channelId).then(
            (c) => seedOccupancy(placeKey(place, c.id), c.call),
            () => {},
          );
        });
        return {
          place,
          channel,
          group,
          role: callerRole(group, members, session.actor),
          calls: { channels, roleOf: roleLookup(members) },
        };
      }
      const role = group.membership?.role ?? (await roleFromMembers(place, groupId));
      return { place, channel, group, role, calls: null };
    } catch (err) {
      // The screen shows only the error from here on: keep no socket open for it.
      lifetime.abort();
      throw err;
    }
  });
  // Read only once ready: reading a resource still loading would suspend the
  // app's boundary, and one that failed throws.
  const ready = (): Loaded | undefined => (loaded.state === "ready" ? loaded() : undefined);

  return (
    <div class="flex min-h-0 flex-1 flex-col" data-testid="remote-channel">
      <div class="flex items-center gap-2 border-b border-border px-[18px] py-2 text-xs text-muted">
        <A
          class="hover:text-accent"
          href={remoteGroupPath(host, groupId)}
          data-testid="remote-channel-group"
        >
          <Name name={ready()?.group.name ?? groupId} />
        </A>
        <span class="text-faint">on</span>
        <span class="font-mono text-ink" data-testid="remote-channel-host">
          {host}
        </span>
      </div>
      <Switch>
        <Match when={loaded.error}>
          <p class="p-8 text-sm text-danger" data-testid="remote-channel-error">
            Could not open this channel: {errorMessage(loaded.error, "unknown error")}
          </p>
        </Match>
        <Match when={ready()}>
          {(view) => {
            const calls = view().calls;
            if (calls) {
              return (
                <CallRoom
                  place={view().place}
                  group={view().group}
                  channel={view().channel}
                  channels={calls.channels}
                  myRole={view().role}
                  roleOf={calls.roleOf}
                  onMinimize={() => navigate(remoteGroupPath(host, groupId))}
                />
              );
            }
            const rights = channelRights(view().role, view().group, view().channel);
            return (
              <ChatView
                channel={view().channel}
                place={view().place}
                canPost={rights.canPost}
                canPostMemo={rights.canPostMemo}
                canPostArticle={rights.canPostArticle}
                canModerate={rights.canModerate}
              />
            );
          }}
        </Match>
        <Match when={true}>
          <p class="p-8 text-sm text-muted" data-testid="remote-channel-loading">
            Opening the channel…
          </p>
        </Match>
      </Switch>
    </div>
  );
};

/**
 * The caller's role from the group's member list, for a provider that omits
 * `membership` (a SHOULD, §5.5); none when the list cannot be read.
 */
async function roleFromMembers(place: ChannelPlace, groupId: string): Promise<string | undefined> {
  const members = await listMembers(place.client, groupId).catch(() => []);
  return members.find((m) => m.user === session.actor)?.role;
}
