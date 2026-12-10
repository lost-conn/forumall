/**
 * A `call` channel's view (card 7; handoff screenshot 07, `proto/voice.jsx`
 * `VoiceFull`): the header (speaker icon, channel name, an "N connected · M
 * federated" pill, MINIMIZE), the tile grid (the focused tile large, the rest
 * around it), and the bottom control bar (mic, deafen, camera, screen,
 * participants, LEAVE).
 *
 * Opening the channel never joins by itself here: when this tab does not hold
 * the channel's call the view is a lobby (who is in it, from the occupancy
 * store) with a JOIN button where the controls go. Joining another call while
 * holding one switches (one call at a time).
 */
import type { Channel, Group } from "@forumall/shared";
import {
  type Component,
  For,
  type JSX,
  Show,
  createEffect,
  createMemo,
  createSignal,
} from "solid-js";

import { callModerationRights } from "../../lib/calls/call-permissions.ts";
import {
  buildRoom,
  callStatus,
  formatElapsed,
  gridColumns,
  holdsCallOf,
  isFederated,
  participantFlags,
} from "../../lib/calls/room-model.ts";
import { type ChannelPlace, placeKey } from "../../lib/channel-place.ts";
import { isolatedName } from "../../lib/names.ts";
import { occupancyOf, rememberChannelName } from "../../stores/call-occupancy.ts";
import { isSpeaking } from "../../stores/call-speaking.ts";
import { callView, dismissCallEnded, dismissCallError, joinCall } from "../../stores/call.ts";
import { displayNameForInGroup, warmProfiles } from "../../stores/profiles.ts";
import { session } from "../../stores/session.ts";
import { useRoomShown } from "../../stores/voice-ui.ts";
import { Icon } from "../Icon.tsx";
import { Name } from "../shared/Name.tsx";
import {
  CameraButton,
  CtrlButton,
  DeafenButton,
  DevicePicker,
  LeaveButton,
  MicButton,
  ScreenButton,
} from "./CallControls.tsx";
import { CallTile, FlagIcons } from "./CallTile.tsx";
import { ModerationMenu } from "./ModerationMenu.tsx";

export interface CallRoomProps {
  place: ChannelPlace;
  group: Group;
  channel: Channel;
  /** Every channel of the group (move targets). */
  channels: readonly Channel[];
  /** The caller's role in the group (`undefined`: not a member). */
  myRole: string | undefined;
  /** A member's role in the group (`undefined`: not a member). */
  roleOf: (actor: string) => string | undefined;
  onMinimize: () => void;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** A notice line under the header (an error, or how the last call ended). */
const Notice: Component<{
  tone: "danger" | "muted";
  testid: string;
  onDismiss: () => void;
  children: JSX.Element;
}> = (props) => (
  <div
    class="mx-[18px] mt-3 flex items-center gap-3 rounded-md border-[1.5px] border-dashed px-3 py-2 font-mono text-[12px]"
    classList={{
      "border-danger text-danger": props.tone === "danger",
      "border-border-strong text-muted": props.tone === "muted",
    }}
    data-testid={props.testid}
  >
    <span class="flex-1">{props.children}</span>
    <button
      type="button"
      class="text-faint hover:text-ink"
      aria-label="Dismiss"
      onClick={props.onDismiss}
    >
      <Icon name="x" size={13} />
    </button>
  </div>
);

/** Why a call ended for us, in words (`duration`: whole seconds it was active). */
export function endedText(
  reason: string,
  by: string | undefined,
  nameOf: (a: string) => string,
  duration?: number,
): string {
  // A composed string: the name is isolated (§5.1.1, `lib/names.ts`).
  const who = by ? ` by ${isolatedName(nameOf(by))}` : "";
  switch (reason) {
    // A direct call's ends (§9.7, §9.8).
    case "declined":
      return by ? `${isolatedName(nameOf(by))} declined the call.` : "The call was declined.";
    case "missed":
      return "No answer.";
    case "cancelled":
      return "The call was cancelled.";
    case "left":
      return duration !== undefined
        ? `The call ended · ${formatElapsed(duration * 1000)}.`
        : "The call ended.";
    case "removed":
      return `You were removed from the call${who}.`;
    case "ended":
      return `The call was ended${who}.`;
    case "access":
      return "You can no longer join this call.";
    case "disconnected":
    case "lost":
      return "The connection to the call was lost.";
    case "signedOut":
      return "You signed out, so you left the call.";
    default:
      return "The call ended.";
  }
}

export const CallRoom: Component<CallRoomProps> = (props) => {
  const host = () => props.place.host;
  const inCall = () => holdsCallOf(callView(), host(), props.channel.id);
  const nameOf = (actor: string) => displayNameForInGroup(actor, props.group.id);
  const occupancy = () => occupancyOf(placeKey(props.place, props.channel.id));

  // People in it: the held call's snapshot, else the channel's occupancy.
  const people = createMemo(() =>
    inCall()
      ? (callView().call?.participants.map((p) => p.user) ?? [])
      : (occupancy()?.occupants.map((o) => o.user) ?? []),
  );
  createEffect(() => warmProfiles(people()));
  createEffect(() => {
    const name = props.channel.name;
    if (name) rememberChannelName(placeKey(props.place, props.channel.id), name);
  });
  const federatedCount = () => people().filter((u) => isFederated(u, host())).length;

  const rightsFor = (target: string) =>
    callModerationRights({
      me: session.actor,
      myRole: props.myRole,
      group: props.group,
      channel: props.channel,
      channels: props.channels,
      target,
      targetRole: props.roleOf(target),
    });

  const [showPeople, setShowPeople] = createSignal(false);
  const [joining, setJoining] = createSignal(false);
  const join = async () => {
    setJoining(true);
    try {
      await joinCall({ host: host(), groupId: props.channel.groupId, channelId: props.channel.id });
    } finally {
      setJoining(false);
    }
  };
  const holdsOther = () => callView().phase !== "idle" && !inCall();
  const endedHere = () => {
    const ended = callView().ended;
    const target = ended?.target;
    return ended && target?.kind !== "direct" && target?.channelId === props.channel.id
      ? ended
      : null;
  };

  const menuFor = (
    user: string,
    serverMuted: boolean,
    serverDeafened: boolean,
    trigger: "tile" | "row",
  ) => (
    <ModerationMenu
      place={props.place}
      groupId={props.channel.groupId}
      channel={props.channel}
      target={user}
      targetName={nameOf(user)}
      serverMuted={serverMuted}
      serverDeafened={serverDeafened}
      rights={rightsFor(user)}
      trigger={trigger}
    />
  );

  return (
    <div class="relative flex min-h-0 flex-1" data-testid="call-room">
      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* header (handoff `pr-chead`) */}
        <header class="flex flex-wrap items-center gap-2.5 border-b border-border px-[18px] py-3">
          <span class="text-accent">
            <Icon name="speaker" size={18} />
          </span>
          <span
            class="min-w-0 truncate font-display text-[18px] font-bold tracking-tight"
            data-testid="call-room-name"
          >
            {props.channel.name ?? props.channel.id}
          </span>
          <span class="pill" data-testid="call-connected">
            <span
              class="fa-livedot"
              classList={{
                "fa-livedot--pending": inCall() && callStatus(callView()).tone === "pending",
                "fa-livedot--trouble": inCall() && callStatus(callView()).tone === "trouble",
              }}
            />
            {people().length} connected
            <Show when={federatedCount() > 0}>
              <span> · {federatedCount()} federated</span>
            </Show>
          </span>
          <Show when={inCall() && callStatus(callView()).tone !== "live"}>
            <span class="fa-meta" data-testid="call-status">
              {callStatus(callView()).label}
            </span>
          </Show>
          <div class="ml-auto flex items-center gap-2">
            <Show when={inCall()}>
              <DevicePicker size="sm" placement="down" />
            </Show>
            <button
              type="button"
              class="btn-ghost px-2.5 py-1.5 text-[11px]"
              onClick={() => props.onMinimize()}
              data-testid="call-minimize"
            >
              <Icon name="chevDown" size={14} />
              Minimize
            </button>
          </div>
        </header>

        <Show when={callView().error}>
          {(err) => (
            <Notice tone="danger" testid="call-error" onDismiss={dismissCallError}>
              {err().message}
            </Notice>
          )}
        </Show>
        <Show when={!inCall() && endedHere()}>
          {(ended) => (
            <Notice tone="muted" testid="call-ended" onDismiss={dismissCallEnded}>
              {endedText(ended().reason, ended().by, nameOf, ended().duration)}
            </Notice>
          )}
        </Show>

        <Show when={inCall()} fallback={<Lobby {...props} nameOf={nameOf} menuFor={menuFor} />}>
          <HeldGrid {...props} nameOf={nameOf} menuFor={menuFor} />
        </Show>

        {/* bottom control bar (handoff `pr-callbar`) */}
        <div class="fa-callbar" data-testid="call-bar">
          <Show
            when={inCall()}
            fallback={
              <button
                type="button"
                class="btn-accent h-[46px] rounded-full px-7 text-sm"
                disabled={joining()}
                onClick={() => void join()}
                data-testid="call-join"
              >
                <Icon name="speaker" size={17} />
                {joining() ? "Joining…" : holdsOther() ? "Switch to this call" : "Join call"}
              </button>
            }
          >
            <MicButton size="lg" />
            <DeafenButton size="lg" />
            <CameraButton size="lg" />
            <ScreenButton size="lg" />
            <CtrlButton
              size="lg"
              icon="users"
              label={showPeople() ? "Hide participants" : "Show participants"}
              variant={showPeople() ? "on" : "plain"}
              pressed={showPeople()}
              testid="call-participants"
              onClick={() => setShowPeople((v) => !v)}
            />
            <LeaveButton size="lg" />
          </Show>
        </div>
      </div>

      {/* participants panel */}
      <Show when={inCall() && showPeople()}>
        <aside
          class="absolute inset-0 z-30 flex flex-col bg-surface md:static md:w-64 md:border-l md:border-border"
          data-testid="call-participants-panel"
        >
          <div class="flex items-center border-b border-border px-3.5 py-3">
            <span class="eyebrow flex-1">In this call · {people().length}</span>
            <button
              type="button"
              class="text-muted hover:text-ink"
              aria-label="Close"
              onClick={() => setShowPeople(false)}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
          <ul class="m-0 flex list-none flex-col gap-0.5 overflow-auto p-2 fa-scroll">
            <For each={callView().call?.participants ?? []}>
              {(p) => {
                const self = () => p.session === callView().session;
                const flags = () =>
                  participantFlags(
                    p,
                    self() ? { muted: callView().muted, deafened: callView().deafened } : undefined,
                  );
                return (
                  <li
                    class="flex items-center gap-2 rounded-md px-2 py-1.5 font-mono text-[12.5px]"
                    data-testid="call-participant-row"
                  >
                    <span
                      class="h-2 w-2 shrink-0 rounded-full"
                      classList={{
                        "bg-accent": isSpeaking(p.session),
                        "bg-border": !isSpeaking(p.session),
                      }}
                    />
                    <span classList={{ "text-ember": flags().muted }}>
                      <Icon name={flags().muted ? "micOff" : "mic"} size={12} />
                    </span>
                    <Name class="min-w-0 flex-1 truncate" name={nameOf(p.user)} />
                    <Show when={isFederated(p.user, host())}>
                      <span class="text-accent">
                        <Icon name="globe" size={11} />
                      </span>
                    </Show>
                    <FlagIcons flags={flags()} />
                    {menuFor(p.user, p.serverMuted, p.serverDeafened, "row")}
                  </li>
                );
              }}
            </For>
          </ul>
        </aside>
      </Show>
    </div>
  );
};

type GridProps = CallRoomProps & {
  nameOf: (actor: string) => string;
  menuFor: (
    user: string,
    serverMuted: boolean,
    serverDeafened: boolean,
    trigger: "tile" | "row",
  ) => JSX.Element;
};

/** The held call's tiles. */
const HeldGrid: Component<GridProps> = (props) => {
  useRoomShown();
  const [pinned, setPinned] = createSignal<string | null>(null);
  const room = createMemo(() => buildRoom(callView(), pinned()));
  const keys = createMemo(() => room().tiles.map((t) => t.key), [], { equals: sameKeys });
  const cols = () => gridColumns(keys().length);
  return (
    <div
      class="fa-callgrid"
      classList={{ "fa-callgrid--single": keys().length <= 1 }}
      style={{ "--fa-cols": String(cols()) }}
      data-testid="call-grid"
    >
      <For each={keys()}>
        {(key) => {
          const tile = () => room().tiles.find((t) => t.key === key);
          return (
            <Show when={tile()}>
              {(t) => (
                <CallTile
                  user={t().user}
                  name={props.nameOf(t().user)}
                  kind={t().kind}
                  self={t().self}
                  federated={t().federated}
                  video={t().video}
                  flags={t().flags}
                  focused={t().focused}
                  large={cols() >= 3}
                  speaking={t().kind === "participant" && isSpeaking(t().session)}
                  onClick={() => setPinned((p) => (p === key ? null : key))}
                  menu={
                    t().kind === "participant" && !t().self
                      ? props.menuFor(
                          t().user,
                          t().flags.serverMuted,
                          t().flags.serverDeafened,
                          "tile",
                        )
                      : undefined
                  }
                />
              )}
            </Show>
          );
        }}
      </For>
    </div>
  );
};

/** Who is in the channel's call, before joining (from the occupancy store). */
const Lobby: Component<GridProps> = (props) => {
  const occupants = () => occupancyOf(placeKey(props.place, props.channel.id))?.occupants ?? [];
  const cols = () => gridColumns(occupants().length);
  return (
    <Show
      when={occupants().length > 0}
      fallback={
        <div class="grid flex-1 place-items-center p-8 text-center" data-testid="call-lobby-empty">
          <div>
            <div class="mx-auto mb-3 grid h-14 w-14 place-items-center rounded-lg border-[1.5px] border-dashed border-border-strong text-muted">
              <Icon name="speaker" size={24} />
            </div>
            <p class="font-display text-[15px] font-bold">Nobody's here yet</p>
            <p class="mt-1 text-sm text-muted">Join to start the call.</p>
          </div>
        </div>
      }
    >
      <div
        class="fa-callgrid"
        classList={{ "fa-callgrid--single": occupants().length <= 1 }}
        style={{ "--fa-cols": String(cols()) }}
        data-testid="call-lobby"
      >
        <For each={occupants()}>
          {(o, i) => (
            <CallTile
              user={o.user}
              name={props.nameOf(o.user)}
              kind="participant"
              self={o.user === session.actor}
              federated={isFederated(o.user, props.place.host)}
              video={null}
              flags={participantFlags(o)}
              focused={i() === 0}
              large={cols() >= 3}
              speaking={false}
              menu={
                o.user !== session.actor
                  ? props.menuFor(o.user, o.serverMuted, o.serverDeafened, "tile")
                  : undefined
              }
            />
          )}
        </For>
      </div>
    </Show>
  );
};
