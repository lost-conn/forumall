/**
 * The moderation menu of a call participant (§9.6), on a room tile or a
 * sidebar participant row: server mute / deafen (and lifting them), remove,
 * move to another call channel of the group, end the call. Offered only as
 * {@link callModerationRights} allows; the provider decides, and its refusal
 * (`403`, `404`, `409`) is shown in the menu.
 */
import type { Channel } from "@forumall/shared";
import { type Component, For, Show, createSignal } from "solid-js";

import {
  endChannelCall,
  moderateCallParticipant,
  moveCallParticipant,
  removeCallParticipant,
} from "../../lib/calls/call-api.ts";
import { type CallModerationRights, anyModeration } from "../../lib/calls/call-permissions.ts";
import type { ChannelPlace } from "../../lib/channel-place.ts";
import { isolatedName } from "../../lib/names.ts";
import { Icon, type IconName } from "../Icon.tsx";
import { errorMessage } from "../groups/ui.tsx";

export const ModerationMenu: Component<{
  place: ChannelPlace;
  groupId: string;
  channel: Channel;
  /** The participant acted on, and how it is shown. */
  target: string;
  targetName: string;
  serverMuted: boolean;
  serverDeafened: boolean;
  rights: CallModerationRights;
  /** Where the menu opens relative to its trigger. */
  align?: "left" | "right";
  /** The trigger's look: a tile's corner button, or a row's inline one. */
  trigger?: "tile" | "row";
}> = (props) => {
  const [open, setOpen] = createSignal(false);
  const [moving, setMoving] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const close = () => {
    setOpen(false);
    setMoving(false);
    setError(null);
  };

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      close();
    } catch (err) {
      setError(errorMessage(err, "The provider refused."));
    } finally {
      setBusy(false);
    }
  };

  const { client } = props.place;
  const ids = () => [props.groupId, props.channel.id, props.target] as const;
  const toggleMute = () =>
    run(() => moderateCallParticipant(client, ...ids(), { serverMuted: !props.serverMuted }));
  const toggleDeafen = () =>
    run(() => moderateCallParticipant(client, ...ids(), { serverDeafened: !props.serverDeafened }));
  const remove = () => run(() => removeCallParticipant(client, ...ids()));
  const moveTo = (to: Channel) => run(() => moveCallParticipant(client, ...ids(), to.id));
  const end = () => {
    if (!confirm("End this call for everyone in it?")) return;
    void run(() => endChannelCall(client, props.groupId, props.channel.id));
  };

  const Item: Component<{
    icon: IconName;
    label: string;
    testid: string;
    danger?: boolean;
    onClick: () => void;
  }> = (item) => (
    <button
      type="button"
      class="flex w-full items-center gap-2.5 px-3 py-2 text-left font-mono text-[12.5px] transition-colors hover:bg-surface-2 disabled:opacity-50"
      classList={{ "text-ink": !item.danger, "text-danger": item.danger }}
      disabled={busy()}
      data-testid={item.testid}
      onClick={(e) => {
        e.stopPropagation();
        item.onClick();
      }}
    >
      <Icon name={item.icon} size={14} />
      {item.label}
    </button>
  );

  return (
    <Show when={anyModeration(props.rights)}>
      <div class="relative">
        <button
          type="button"
          class={
            props.trigger === "row"
              ? "grid h-6 w-6 place-items-center rounded-sm text-faint hover:(bg-surface text-ink)"
              : "grid h-7 w-7 place-items-center rounded-sm border-[1.5px] border-border-strong bg-canvas text-muted hover:text-ink"
          }
          aria-label={`Moderate ${isolatedName(props.targetName)}`}
          title="Moderate"
          aria-expanded={open()}
          data-testid="call-moderate"
          onClick={(e) => {
            e.stopPropagation();
            if (open()) close();
            else setOpen(true);
          }}
        >
          <Icon name="more" size={14} />
        </button>
        <Show when={open()}>
          <button
            type="button"
            class="fixed inset-0 z-40 cursor-default"
            aria-label="Close menu"
            onClick={(e) => {
              e.stopPropagation();
              close();
            }}
          />
          <div
            class="absolute top-full z-50 mt-1 w-56 overflow-hidden rounded-md border-[1.5px] border-border-strong bg-surface shadow-[3px_3px_0_var(--shadow-col)]"
            classList={{ "right-0": props.align !== "left", "left-0": props.align === "left" }}
            data-testid="call-moderation-menu"
          >
            <Show
              when={!moving()}
              fallback={
                <>
                  <div class="eyebrow px-3 pb-1 pt-2">Move to</div>
                  <For each={props.rights.moveTo}>
                    {(ch) => (
                      <Item
                        icon="speaker"
                        label={ch.name ?? ch.id}
                        testid="call-move-target"
                        onClick={() => void moveTo(ch)}
                      />
                    )}
                  </For>
                  <Item
                    icon="chevLeft"
                    label="Back"
                    testid="call-move-back"
                    onClick={() => setMoving(false)}
                  />
                </>
              }
            >
              <Show when={props.rights.mute}>
                <Item
                  icon="micOff"
                  label={props.serverMuted ? "Lift server mute" : "Server mute"}
                  testid="call-server-mute"
                  onClick={() => void toggleMute()}
                />
              </Show>
              <Show when={props.rights.deafen}>
                <Item
                  icon="headphonesOff"
                  label={props.serverDeafened ? "Lift server deafen" : "Server deafen"}
                  testid="call-server-deafen"
                  onClick={() => void toggleDeafen()}
                />
              </Show>
              <Show when={props.rights.moveTo.length > 0}>
                <Item
                  icon="move"
                  label="Move to…"
                  testid="call-move"
                  onClick={() => setMoving(true)}
                />
              </Show>
              <Show when={props.rights.remove}>
                <Item
                  icon="x"
                  label="Remove from call"
                  testid="call-remove"
                  danger
                  onClick={() => void remove()}
                />
              </Show>
              <Show when={props.rights.end}>
                <div class="fa-divider" />
                <Item
                  icon="x"
                  label="End call for everyone"
                  testid="call-end"
                  danger
                  onClick={end}
                />
              </Show>
            </Show>
            <Show when={error()}>
              <p
                class="border-t border-border px-3 py-2 text-xs text-danger"
                data-testid="call-moderation-error"
              >
                {error()}
              </p>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
};
