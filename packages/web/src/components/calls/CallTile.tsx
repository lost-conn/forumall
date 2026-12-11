/**
 * One tile of the voice room (card 7, handoff `pr-tile`): the participant's
 * video (camera, or a shared screen) when there is one, else its avatar; the
 * name label at the bottom-left with its microphone state, the globe for a
 * federated participant and the deafen / moderator icons; the speaking ring;
 * and, where permitted, the moderation menu in the top-right corner.
 */
import { type Component, type JSX, Show, createEffect, on, onCleanup } from "solid-js";

import { type ParticipantFlags, avatarAccent } from "../../lib/calls/room-model.ts";
import { nameInitials } from "../../lib/names.ts";
import { Icon } from "../Icon.tsx";
import { Name } from "../shared/Name.tsx";
import { Avatar } from "../social/Avatar.tsx";

/** A `<video>` showing one track; replaced only when the track changes. */
export const TrackVideo: Component<{
  track: MediaStreamTrack;
  mirror?: boolean;
  contain?: boolean;
}> = (props) => {
  let el: HTMLVideoElement | undefined;
  createEffect(
    on(
      () => props.track,
      (track) => {
        if (!el) return;
        el.srcObject = new MediaStream([track]);
        void el.play().catch(() => undefined);
      },
    ),
  );
  onCleanup(() => {
    if (el) el.srcObject = null;
  });
  return (
    <video
      ref={el}
      class="fa-tile__video"
      classList={{
        "fa-tile__video--mirror": props.mirror,
        "fa-tile__video--contain": props.contain,
      }}
      autoplay
      playsinline
      muted
      data-testid="call-video"
    />
  );
};

/** The small state icons after a name (§9.5). */
export const FlagIcons: Component<{ flags: ParticipantFlags; size?: number }> = (props) => {
  const size = () => props.size ?? 12;
  return (
    <>
      <Show when={props.flags.deafened && !props.flags.serverDeafened}>
        <span class="text-ember" title="Deafened" data-testid="flag-deafened">
          <Icon name="headphonesOff" size={size()} />
        </span>
      </Show>
      <Show when={props.flags.serverMuted}>
        <span class="text-danger" title="Muted by a moderator" data-testid="flag-server-muted">
          <Icon name="shield" size={size()} />
        </span>
      </Show>
      <Show when={props.flags.serverDeafened}>
        <span
          class="text-danger"
          title="Deafened by a moderator"
          data-testid="flag-server-deafened"
        >
          <Icon name="headphonesOff" size={size()} />
        </span>
      </Show>
    </>
  );
};

export const CallTile: Component<{
  user: string;
  name: string;
  kind: "participant" | "screen";
  self: boolean;
  federated: boolean;
  video: MediaStreamTrack | null;
  flags: ParticipantFlags;
  focused: boolean;
  /** Draw the focused tile large (3+ tiles on a wide screen). */
  large: boolean;
  speaking: boolean;
  onClick?: () => void;
  /** The moderation menu, where permitted. */
  menu?: JSX.Element;
  testid?: string;
}> = (props) => {
  const accent = () => avatarAccent(props.user);
  const avatarSize = () => (props.focused && props.large ? 84 : 54);
  return (
    <div
      class="fa-tile"
      classList={{
        "fa-tile--focus": props.focused && props.large,
        "fa-tile--speaking": props.speaking,
      }}
      data-testid={props.testid ?? "call-tile"}
      data-user={props.user}
      data-kind={props.kind}
      data-focused={props.focused ? "true" : "false"}
      data-speaking={props.speaking ? "true" : "false"}
      data-video={props.video ? "true" : "false"}
    >
      <Show
        when={props.video}
        fallback={
          <span
            class="fa-ava fa-ava--lg"
            classList={{
              "fa-ava--phosphor": accent() === "phosphor",
              "fa-ava--ember": accent() === "ember",
            }}
            style={{
              width: `${avatarSize()}px`,
              height: `${avatarSize()}px`,
              "font-size": `${Math.round(avatarSize() * 0.36)}px`,
            }}
          >
            <Avatar actor={props.user} initials={nameInitials(props.name)} />
          </span>
        }
      >
        {(track) => (
          <TrackVideo
            track={track()}
            mirror={props.self && props.kind === "participant"}
            contain={props.kind === "screen"}
          />
        )}
      </Show>
      {/* The whole tile focuses (pins) it; the label and menu sit above. */}
      <Show when={props.onClick}>
        <button
          type="button"
          class="absolute inset-0 cursor-pointer"
          aria-label={props.focused ? "Unpin this tile" : "Focus this tile"}
          aria-pressed={props.focused}
          data-testid="call-tile-focus"
          onClick={() => props.onClick?.()}
        />
      </Show>
      <div class="fa-tile__label pointer-events-none">
        <Show
          when={props.kind === "participant"}
          fallback={
            <span class="text-accent">
              <Icon name="screen" size={12} />
            </span>
          }
        >
          <span
            classList={{ "text-ember": props.flags.muted || props.flags.serverMuted }}
            data-testid="flag-mic"
            data-muted={props.flags.muted || props.flags.serverMuted ? "true" : "false"}
          >
            <Icon
              name={props.flags.muted || props.flags.serverMuted ? "micOff" : "mic"}
              size={12}
            />
          </span>
        </Show>
        <Name class="truncate" name={props.name} />
        <Show when={props.self}>
          <span class="text-faint">(you)</span>
        </Show>
        <Show when={props.federated}>
          <span class="text-accent" title="From another provider" data-testid="flag-federated">
            <Icon name="globe" size={11} />
          </span>
        </Show>
        <Show when={props.kind === "participant"}>
          <FlagIcons flags={props.flags} />
        </Show>
      </div>
      <Show when={props.menu}>
        <div class="fa-tile__menu">{props.menu}</div>
      </Show>
    </div>
  );
};
