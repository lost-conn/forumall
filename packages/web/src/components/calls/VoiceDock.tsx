/**
 * The voice dock (card 7; handoff `VoiceDock`, the card at the bottom of the
 * channel column in screenshot 07): while a call is held, wherever the person
 * browses. The call's channel with its live dot (the connection state) and
 * elapsed time, the expand button back to the room, the device picker, a
 * stack of who is in it, and mic / deafen / camera / screen / leave.
 *
 * When the call has just ended (or could not be joined) it stays as a short
 * notice until dismissed, so a removal or a lost connection is never silent.
 */
import { useNavigate } from "@solidjs/router";
import { type Component, For, Show, createEffect, createSignal, onCleanup } from "solid-js";

import { dmPath, groupPath, remoteChannelPath } from "../../lib/app-paths.ts";
import { avatarAccent, callStatus, formatElapsed } from "../../lib/calls/room-model.ts";
import { isolatedName, nameInitials } from "../../lib/names.ts";
import { channelNameOf } from "../../stores/call-occupancy.ts";
import { isSpeaking } from "../../stores/call-speaking.ts";
import { callView, dismissCallEnded, dismissCallError } from "../../stores/call.ts";
import { isHomeHost } from "../../stores/channel-places.ts";
import { chat } from "../../stores/chat.ts";
import { displayNameFor, warmProfiles } from "../../stores/profiles.ts";
import { requestChannel } from "../../stores/voice-ui.ts";
import { Icon } from "../Icon.tsx";
import { Name } from "../shared/Name.tsx";
import { Avatar } from "../social/Avatar.tsx";
import {
  CameraButton,
  DeafenButton,
  DevicePicker,
  LeaveButton,
  MicButton,
  ScreenButton,
} from "./CallControls.tsx";
import { endedText } from "./CallRoom.tsx";

/** How many avatars the stack shows before "+N". */
const STACK = 3;

/** A ticking clock while mounted (one tick a second). */
function useNow(): () => number {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));
  return now;
}

export const VoiceDock: Component<{ floating?: boolean }> = (props) => {
  const navigate = useNavigate();
  const now = useNow();
  const view = callView;
  const held = () => view().phase !== "idle" && view().target !== null;
  const target = () => view().target;
  /** A direct call's dock names the other person (§9.7). */
  const peer = () => {
    const t = target();
    return t?.kind === "direct" ? t.peer : null;
  };
  const channelName = () => {
    const t = target();
    if (!t) return "";
    if (t.kind === "direct") return ""; // the person's name, shown with <Name>
    const home = isHomeHost(t.host);
    return (
      (home ? chat.channels[t.channelId]?.name : undefined) ??
      channelNameOf(home ? t.channelId : `${t.host}/${t.channelId}`) ??
      t.channelId
    );
  };
  const participants = () => view().call?.participants ?? [];
  createEffect(() => {
    const other = peer();
    warmProfiles([...participants().map((p) => p.user), ...(other ? [other] : [])]);
  });
  const status = () => callStatus(view());
  const elapsed = () => {
    // A direct call counts from its answer, a channel call from its start.
    const since = peer() ? view().answeredAt : Date.parse(view().call?.startedAt ?? "");
    return since !== null && Number.isFinite(since) ? formatElapsed(now() - since) : "";
  };
  const canExpand = () => target() !== null;
  const expand = () => {
    const t = target();
    if (!t) return;
    // A direct call is shown in its conversation.
    if (t.kind === "direct") {
      navigate(dmPath(t.dmId));
      return;
    }
    // A call of a group on another provider has its own screen (§8.5).
    if (!isHomeHost(t.host)) {
      navigate(remoteChannelPath(t.host, t.groupId, t.channelId));
      return;
    }
    requestChannel(t.groupId, t.channelId);
    navigate(groupPath(t.groupId));
  };

  return (
    <Show
      when={held()}
      fallback={
        <Show when={view().ended ?? view().error}>
          <div
            class="fa-voicedock flex items-start gap-2 font-mono text-[12px] text-muted"
            classList={{ "shadow-[3px_3px_0_var(--shadow-col)]": props.floating }}
            data-testid="voice-dock-notice"
          >
            <span class="flex-1">
              {view().ended
                ? endedText(
                    view().ended?.reason ?? "",
                    view().ended?.by,
                    displayNameFor,
                    view().ended?.duration,
                  )
                : view().error?.message}
            </span>
            <button
              type="button"
              class="text-faint hover:text-ink"
              aria-label="Dismiss"
              onClick={() => {
                dismissCallEnded();
                dismissCallError();
              }}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        </Show>
      }
    >
      <div
        class="fa-voicedock"
        classList={{ "shadow-[3px_3px_0_var(--shadow-col)] bg-surface": props.floating }}
        data-testid="voice-dock"
        data-phase={view().phase}
      >
        {/* top: live dot, speaker, channel, elapsed / state, expand */}
        <div class="flex items-center gap-[7px] text-accent">
          <span
            class="fa-livedot"
            classList={{
              "fa-livedot--pending": status().tone === "pending",
              "fa-livedot--trouble": status().tone === "trouble",
            }}
            title={status().label}
            data-testid="voice-dock-state"
            data-tone={status().tone}
          />
          <Icon name={peer() ? "phone" : "speaker"} size={14} />
          <span
            class="min-w-0 truncate font-display text-[13px] font-semibold"
            data-testid="voice-dock-channel"
          >
            <Show when={peer()} fallback={channelName()}>
              {(who) => <Name name={displayNameFor(who())} />}
            </Show>
          </span>
          <span class="fa-meta ml-auto" data-testid="voice-dock-elapsed">
            {status().tone === "live" ? elapsed() : status().label}
          </span>
          <DevicePicker size="sm" trigger="icon" placement="up" />
          <Show when={canExpand()}>
            <button
              type="button"
              class="grid h-6 w-6 shrink-0 place-items-center rounded-sm text-accent hover:bg-surface"
              title="Open the call"
              aria-label="Open the call"
              data-testid="voice-dock-expand"
              onClick={expand}
            >
              <Icon name="expand" size={14} />
            </button>
          </Show>
        </div>

        {/* who is in it */}
        <div class="my-[9px] flex items-center gap-[5px]" data-testid="voice-dock-avatars">
          <For each={participants().slice(0, STACK)}>
            {(p) => {
              const accent = avatarAccent(p.user);
              return (
                <span
                  class="fa-ava fa-ava--sm"
                  classList={{
                    "fa-ava--phosphor": accent === "phosphor",
                    "fa-ava--ember": accent === "ember",
                    "outline outline-2 outline-accent outline-offset-1": isSpeaking(p.session),
                  }}
                  title={isolatedName(displayNameFor(p.user))}
                >
                  <Avatar actor={p.user} initials={nameInitials(displayNameFor(p.user))} />
                </span>
              );
            }}
          </For>
          <Show when={participants().length > STACK}>
            <span class="fa-ava fa-ava--sm text-[11px]">+{participants().length - STACK}</span>
          </Show>
          <Show when={participants().length === 0}>
            <span class="fa-meta">{status().label}</span>
          </Show>
        </div>

        {/* controls */}
        <div class="flex items-center gap-1.5">
          <MicButton size="sm" />
          <DeafenButton size="sm" />
          <CameraButton size="sm" />
          <ScreenButton size="sm" />
          <LeaveButton size="sm" />
        </div>
      </div>
    </Show>
  );
};
