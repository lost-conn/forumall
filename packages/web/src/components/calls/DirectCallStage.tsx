/**
 * A direct call in its conversation (§9.7): above the DM thread while this tab
 * holds the conversation's call. Ringing the other side it shows their avatar
 * and "Calling…" / "Ringing…" with a hang-up; once answered, the two tiles
 * (the same tiles as a voice room, `CallTile`) and the room's controls (mic,
 * deafen, camera, screen, hang up). Elsewhere in the app the voice dock carries
 * the call, naming the other person.
 */
import { type Component, For, Show, createMemo, createSignal, onCleanup } from "solid-js";

import {
  buildRoom,
  callStatus,
  directCallState,
  formatElapsed,
  gridColumns,
} from "../../lib/calls/room-model.ts";
import { nameInitials } from "../../lib/names.ts";
import { isSpeaking } from "../../stores/call-speaking.ts";
import { callView, leaveCall } from "../../stores/call.ts";
import { displayNameFor } from "../../stores/profiles.ts";
import { useRoomShown } from "../../stores/voice-ui.ts";
import { Icon } from "../Icon.tsx";
import { Name } from "../shared/Name.tsx";
import { Avatar } from "../social/Avatar.tsx";
import {
  CameraButton,
  DeafenButton,
  DevicePicker,
  MicButton,
  ScreenButton,
} from "./CallControls.tsx";
import { CallTile } from "./CallTile.tsx";

/** A ticking clock while mounted (one tick a second). */
function useNow(): () => number {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));
  return now;
}

/** The red hang-up button (a ringing call is cancelled, an active one left). */
const HangUp: Component<{ ringing: boolean }> = (props) => (
  <button
    type="button"
    class="btn-base ml-1.5 inline-flex h-[42px] items-center gap-2 rounded-full border-[1.5px] border-danger bg-danger px-5 font-mono text-sm font-bold uppercase tracking-wide text-white shadow-[3px_3px_0_var(--shadow-col)]"
    data-testid="direct-call-hangup"
    onClick={() => leaveCall()}
  >
    <Icon name="phoneOff" size={17} />
    {props.ringing ? "Cancel" : "Hang up"}
  </button>
);

export const DirectCallStage: Component = () => {
  useRoomShown();
  const peer = () => {
    const target = callView().target;
    return target?.kind === "direct" ? target.peer : "";
  };
  const now = useNow();
  const state = () => directCallState(callView());
  const room = createMemo(() => buildRoom(callView()));
  const cols = () => Math.min(2, gridColumns(room().tiles.length));
  const elapsed = () => {
    const since = callView().answeredAt;
    return since !== null ? formatElapsed(now() - since) : "";
  };
  const status = () => callStatus(callView());
  return (
    <section
      class="flex flex-col border-b border-border bg-surface-2"
      data-testid="direct-call-stage"
      data-state={state() ?? "none"}
    >
      <Show
        when={state() === "active"}
        fallback={
          <div class="flex flex-col items-center gap-3 px-6 py-6 text-center">
            <span class="fa-ava fa-ava--lg" style={{ width: "72px", height: "72px" }}>
              <Avatar actor={peer()} initials={nameInitials(displayNameFor(peer()))} />
            </span>
            <div>
              <Name class="font-display text-[16px] font-bold" name={displayNameFor(peer())} />
              <p class="fa-meta mt-1" data-testid="direct-call-status">
                {status().label}
              </p>
            </div>
            <div class="flex items-center gap-1.5">
              <MicButton size="lg" />
              <HangUp ringing />
            </div>
          </div>
        }
      >
        <div class="flex items-center gap-2 px-4 pt-3 font-mono text-[12px] text-muted">
          <span
            class="fa-livedot"
            classList={{
              "fa-livedot--pending": status().tone === "pending",
              "fa-livedot--trouble": status().tone === "trouble",
            }}
          />
          <span data-testid="direct-call-status">
            {status().tone === "live" ? elapsed() : status().label}
          </span>
          <span class="ml-auto">
            <DevicePicker size="sm" placement="down" />
          </span>
        </div>
        <div
          class="fa-callgrid max-h-[46vh]"
          classList={{ "fa-callgrid--single": room().tiles.length <= 1 }}
          style={{ "--fa-cols": String(cols()) }}
          data-testid="direct-call-grid"
        >
          <For each={room().tiles}>
            {(t) => (
              <CallTile
                user={t.user}
                name={displayNameFor(t.user)}
                kind={t.kind}
                self={t.self}
                federated={t.federated}
                video={t.video}
                flags={t.flags}
                focused={false}
                large={false}
                speaking={t.kind === "participant" && isSpeaking(t.session)}
              />
            )}
          </For>
        </div>
        <div class="flex items-center justify-center gap-1.5 px-4 pb-3" data-testid="call-bar">
          <MicButton size="lg" />
          <DeafenButton size="lg" />
          <CameraButton size="lg" />
          <ScreenButton size="lg" />
          <HangUp ringing={false} />
        </div>
      </Show>
    </section>
  );
};
