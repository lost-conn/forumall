/**
 * The channel column's VOICE group (card 7; handoff `ChannelList`): each
 * `call` channel with the speaker icon and how many are in its call, and under
 * it who is (speaking ring and state icons; moderation menu where permitted).
 * Clicking a channel opens its room and joins its call.
 *
 * Occupancy comes from the channel's `call` summary plus the channel's live
 * `call.*` events (`stores/call-occupancy.ts`), followed while the list is
 * shown; for the call this tab holds, from the held call's own snapshot.
 */
import type { Channel, Group } from "@forumall/shared";
import { useQueryClient } from "@tanstack/solid-query";
import {
  type Component,
  For,
  type JSX,
  Show,
  createEffect,
  createMemo,
  on,
  onCleanup,
} from "solid-js";

import { callModerationRights } from "../../lib/calls/call-permissions.ts";
import {
  avatarAccent,
  holdsCallOf,
  isFederated,
  participantFlags,
} from "../../lib/calls/room-model.ts";
import { type ChannelPlace, placeKey } from "../../lib/channel-place.ts";
import { nameInitials } from "../../lib/names.ts";
import {
  occupancyOf,
  rememberChannelName,
  seedOccupancy,
  watchCallChannels,
} from "../../stores/call-occupancy.ts";
import { isSpeaking } from "../../stores/call-speaking.ts";
import { callView, joinCall } from "../../stores/call.ts";
import { displayNameForInGroup, warmProfiles } from "../../stores/profiles.ts";
import { session } from "../../stores/session.ts";
import { Icon } from "../Icon.tsx";
import { groupsKeys } from "../groups/queries.ts";
import { Name } from "../shared/Name.tsx";
import { Avatar } from "../social/Avatar.tsx";
import { FlagIcons } from "./CallTile.tsx";
import { ModerationMenu } from "./ModerationMenu.tsx";

interface Row {
  user: string;
  session: string | null;
  muted: boolean;
  deafened: boolean;
  camera: boolean;
  screen: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
}

export const VoiceChannelList: Component<{
  place: ChannelPlace;
  group: Group;
  /** Every channel of the group (the list shows its `call` ones). */
  channels: readonly Channel[];
  myRole: string | undefined;
  roleOf: (actor: string) => string | undefined;
  openId: string | null;
  onOpen: (channel: Channel) => void;
  /** The manage control for a channel (manager only), from the group view. */
  manage?: (channel: Channel) => JSX.Element;
  /**
   * Re-read the channels' summaries after the socket reconnected, when events
   * may have been missed. Default: refetch the home group's channel query.
   */
  onReconnect?: () => void;
}> = (props) => {
  const queryClient = props.onReconnect ? null : useQueryClient();
  const callChannels = () => props.channels.filter((c) => c.type === "call");

  // The summaries seed the occupancy each time the channel list is read.
  createEffect(() => {
    for (const ch of callChannels()) {
      const key = placeKey(props.place, ch.id);
      seedOccupancy(key, ch.call);
      if (ch.name) rememberChannelName(key, ch.name);
    }
  });
  // The live events, on a subscription held while the list is shown.
  const watchedIds = createMemo(() =>
    callChannels()
      .map((c) => c.id)
      .join("\n"),
  );
  createEffect(
    on(watchedIds, (joined) => {
      const ids = joined ? joined.split("\n") : [];
      const watching = new AbortController();
      watchCallChannels(props.place, ids, watching.signal, () => {
        if (props.onReconnect) props.onReconnect();
        else void queryClient?.invalidateQueries({ queryKey: groupsKeys.channels(props.group.id) });
      });
      onCleanup(() => watching.abort());
    }),
  );

  const rowsOf = (ch: Channel): Row[] => {
    const view = callView();
    if (holdsCallOf(view, props.place.host, ch.id) && view.call) {
      return view.call.participants.map((p) => {
        const self = p.session === view.session;
        const flags = participantFlags(
          p,
          self ? { muted: view.muted, deafened: view.deafened } : undefined,
        );
        return { ...flags, user: p.user, session: p.session };
      });
    }
    return (occupancyOf(placeKey(props.place, ch.id))?.occupants ?? []).map((o) => ({
      ...participantFlags(o),
      user: o.user,
      session: null,
    }));
  };
  createEffect(() => warmProfiles(callChannels().flatMap((ch) => rowsOf(ch).map((r) => r.user))));

  const nameOf = (actor: string) => displayNameForInGroup(actor, props.group.id);

  const open = (ch: Channel) => {
    props.onOpen(ch);
    if (!holdsCallOf(callView(), props.place.host, ch.id)) {
      void joinCall({ host: props.place.host, groupId: ch.groupId, channelId: ch.id });
    }
  };

  return (
    <Show when={callChannels().length > 0}>
      <div class="flex items-center gap-1.5 px-2 pt-4 pb-1">
        <span class="eyebrow flex-1">Voice</span>
      </div>
      <ul class="m-0 flex list-none flex-col gap-0.5 p-0" data-testid="voice-channels">
        <For each={callChannels()}>
          {(ch) => {
            const rows = () => rowsOf(ch);
            const active = () => props.openId === ch.id;
            const held = () => holdsCallOf(callView(), props.place.host, ch.id);
            return (
              <li data-testid="voice-channel" data-channel-name={ch.name ?? ch.id}>
                <div
                  class="group flex items-center gap-[9px] rounded-md border-[1.5px] px-[9px] py-1.5 font-mono text-[13px] transition-colors"
                  classList={{
                    "border-accent bg-accent-soft text-accent": active() || held(),
                    "border-transparent text-muted hover:(bg-surface-2 text-ink)":
                      !active() && !held(),
                  }}
                >
                  <Icon name="speaker" size={15} />
                  <button
                    type="button"
                    class="min-w-0 flex-1 truncate text-left"
                    data-testid="open-voice-channel"
                    title={held() ? "Open the call" : "Join the call"}
                    onClick={() => open(ch)}
                  >
                    {ch.name ?? ch.id}
                  </button>
                  <Show when={rows().length > 0}>
                    <span class="fa-meta" data-testid="voice-channel-count">
                      {rows().length}
                      <Show when={ch.callLimit !== undefined}>/{ch.callLimit}</Show>
                    </span>
                  </Show>
                  <Show when={ch.tier !== "group"}>
                    <Icon name="lock" size={11} />
                  </Show>
                  {props.manage?.(ch)}
                </div>
                <Show when={rows().length > 0}>
                  <ul
                    class="m-0 mb-1 flex list-none flex-col gap-px py-0.5 pl-[30px] pr-1"
                    data-testid="voice-occupants"
                  >
                    <For each={rows()}>
                      {(r) => {
                        const accent = avatarAccent(r.user);
                        return (
                          <li
                            class="group/occ flex items-center gap-2 rounded-sm px-1 py-[3px] font-mono text-[12px] text-muted hover:bg-surface-2"
                            data-testid="voice-occupant"
                            data-user={r.user}
                          >
                            <span
                              class="fa-ava fa-ava--sm"
                              style={{ width: "20px", height: "20px", "font-size": "10px" }}
                              classList={{
                                "fa-ava--phosphor": accent === "phosphor",
                                "fa-ava--ember": accent === "ember",
                                "outline outline-2 outline-accent outline-offset-1": isSpeaking(
                                  r.session,
                                ),
                              }}
                            >
                              <Avatar actor={r.user} initials={nameInitials(nameOf(r.user))} />
                            </span>
                            <Name class="min-w-0 flex-1 truncate" name={nameOf(r.user)} />
                            <Show when={isFederated(r.user, props.place.host)}>
                              <span class="text-accent">
                                <Icon name="globe" size={10} />
                              </span>
                            </Show>
                            <Show when={r.muted && !r.serverMuted}>
                              <span class="text-ember" title="Muted">
                                <Icon name="micOff" size={11} />
                              </span>
                            </Show>
                            <Show when={r.camera}>
                              <span title="Camera on">
                                <Icon name="video" size={11} />
                              </span>
                            </Show>
                            <Show when={r.screen}>
                              <span title="Sharing a screen">
                                <Icon name="screen" size={11} />
                              </span>
                            </Show>
                            <FlagIcons flags={r} size={11} />
                            <span class="opacity-100 md:opacity-0 md:group-hover/occ:opacity-100">
                              <ModerationMenu
                                place={props.place}
                                groupId={ch.groupId}
                                channel={ch}
                                target={r.user}
                                targetName={nameOf(r.user)}
                                serverMuted={r.serverMuted}
                                serverDeafened={r.serverDeafened}
                                rights={callModerationRights({
                                  me: session.actor,
                                  myRole: props.myRole,
                                  group: props.group,
                                  channel: ch,
                                  channels: props.channels,
                                  target: r.user,
                                  targetRole: props.roleOf(r.user),
                                })}
                                trigger="row"
                              />
                            </span>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
    </Show>
  );
};
