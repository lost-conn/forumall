import { useQuery } from "@tanstack/solid-query";
import type { Component, JSX } from "solid-js";
import { For, Show, createSignal, onMount } from "solid-js";
import { pushPref, pushWasOnForSomeone } from "../../lib/push-prefs.ts";
import { pushDetailText } from "../../lib/push-text.ts";
import { isPushSupported, pushPermission } from "../../lib/push.ts";
import {
  type NotificationMode,
  clearPref,
  effectiveModeFor,
  modeFor,
  setPref,
} from "../../stores/notification-prefs.ts";
import {
  badgeEnabled,
  desktopEnabled,
  setBadgeEnabled,
  setDesktopEnabled,
  setSoundEnabled,
  soundEnabled,
} from "../../stores/notify-prefs.ts";
import { disablePush, enablePush, pushStatus, syncPush } from "../../stores/push-controller.ts";
import { session } from "../../stores/session.ts";
import { channelsQuery, myGroupsQuery } from "../groups/queries.ts";
/**
 * Notification settings — device-local toggles. The chime + unread badges are
 * pure client prefs (localStorage, via the notify-prefs store). The third toggle,
 * "Push notifications", enrols THIS device for real Web Push: it requests
 * Notification permission, subscribes via the service worker's PushManager, and
 * registers the subscription with the provider (all signed). It shows whether
 * that is really the case now, and why not otherwise; it is disabled with a hint
 * when push is unsupported (e.g. the Vite dev server, where the SW does not
 * register), permission has been denied, or the provider does not offer push.
 */
import { Name } from "../shared/Name.tsx";
import { SettingsSection } from "../shared/SettingsSection.tsx";
import { Toggle } from "../shared/Toggle.tsx";

export const NotificationSettings: Component = () => {
  const [busy, setBusy] = createSignal(false);

  // Capability + permission are read once on mount (they don't change reactively).
  const supported = isPushSupported();
  const [denied, setDenied] = createSignal(false);

  onMount(() => {
    setDenied(pushPermission() === "denied");
    void syncPush();
  });

  const pushOn = (): boolean => pushStatus()?.kind === "on";
  // The choice changes only along with the status, which is what is tracked.
  const pushWanted = (): boolean =>
    pushStatus() !== null && session.actor !== null && pushPref(session.actor) === "on";
  const pushDisabled = (): boolean =>
    busy() ||
    [undefined, "unsupported", "blocked", "not_offered", "elsewhere"].includes(pushStatus()?.kind);
  const pushDetail = (): string =>
    pushDetailText(
      pushStatus(),
      pushWanted(),
      session.actor !== null && pushWasOnForSomeone(session.actor),
    );

  const desktopDetail = (): string => {
    if (!supported) return "Not available on this device or in development.";
    if (denied()) return "Blocked — allow notifications in your browser settings to enable.";
    return "Show a notification when a message arrives while this tab is open but not focused.";
  };

  // Desktop alerts ride on the granted Notification permission (the same one the
  // push toggle requests). Turning this on while permission is still un-asked
  // prompts for it directly, so it works without enrolling in Web Push.
  async function toggleDesktop(on: boolean): Promise<void> {
    if (on && typeof Notification !== "undefined" && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        /* ignore — the pref still flips; it's simply a no-op until granted */
      }
      setDenied(pushPermission() === "denied");
      void syncPush();
    }
    setDesktopEnabled(on);
  }

  async function togglePush(on: boolean): Promise<void> {
    setBusy(true);
    try {
      await (on ? enablePush() : disablePush());
    } finally {
      setBusy(false);
      setDenied(pushPermission() === "denied");
    }
  }

  return (
    <>
      <SettingsSection
        title="Notifications"
        description="Sounds and unread badges. Stored on this device only."
        testid="notification-settings"
      >
        <Toggle
          testid="notify-sound-toggle"
          label="Notification sounds"
          detail="Play a soft chime for new direct messages, mentions, and replies."
          checked={soundEnabled()}
          onToggle={setSoundEnabled}
        />
        <Toggle
          testid="notify-badge-toggle"
          label="Unread badges"
          detail="Show your unread count on the tab title, favicon, and app icon."
          checked={badgeEnabled()}
          onToggle={setBadgeEnabled}
        />
        <Toggle
          testid="notify-desktop-toggle"
          label="Desktop alerts when away"
          detail={desktopDetail()}
          checked={desktopEnabled()}
          disabled={!supported || denied()}
          onToggle={(on) => void toggleDesktop(on)}
        />
        <Toggle
          testid="notify-push-toggle"
          label="Push notifications"
          detail={pushDetail()}
          checked={pushOn()}
          disabled={pushDisabled()}
          onToggle={(on) => void togglePush(on)}
        />
        {/* Wanted but not on: it is retried, so it must be possible to say no. */}
        <Show when={pushWanted() && !pushOn() && pushStatus()?.kind !== "unsupported"}>
          <button
            type="button"
            class="btn-ghost mt-2 px-3 py-1.5 text-[11px]"
            data-testid="notify-push-give-up"
            disabled={busy()}
            onClick={() => void togglePush(false)}
          >
            Keep push off
          </button>
        </Show>
      </SettingsSection>
      <ChannelGroupNotificationSettings />
    </>
  );
};

/** The pickable modes + labels for the per-scope segmented control. */
const SCOPE_MODES: ReadonlyArray<{ mode: NotificationMode; label: string }> = [
  { mode: "all", label: "All" },
  { mode: "mentions", label: "Mentions" },
  { mode: "none", label: "Muted" },
];

/**
 * A small segmented mode picker for one scope (group or channel). It writes the
 * server-backed pref; `inherited` lets a channel offer an explicit "Inherit"
 * state (revert to the group default).
 */
function ModePicker(props: {
  scopeType: "group" | "channel";
  scopeId: string;
  inheritedLabel?: string;
}): JSX.Element {
  const explicit = (): NotificationMode | undefined => modeFor(props.scopeType, props.scopeId);
  return (
    <div
      class="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-surface-2 p-0.5"
      data-testid={`mode-picker-${props.scopeId}`}
    >
      <For each={SCOPE_MODES}>
        {(opt) => (
          <button
            type="button"
            class="rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors"
            classList={{
              "bg-accent-soft text-accent": explicit() === opt.mode,
              "text-muted hover:text-ink": explicit() !== opt.mode,
            }}
            data-testid={`mode-${props.scopeId}-${opt.mode}`}
            onClick={() => setPref(props.scopeType, props.scopeId, opt.mode)}
          >
            {opt.label}
          </button>
        )}
      </For>
      <Show when={props.inheritedLabel}>
        <button
          type="button"
          class="rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors"
          classList={{
            "bg-accent-soft text-accent": explicit() === undefined,
            "text-muted hover:text-ink": explicit() !== undefined,
          }}
          data-testid={`mode-${props.scopeId}-inherit`}
          onClick={() => clearPref(props.scopeType, props.scopeId)}
          title={props.inheritedLabel}
        >
          Inherit
        </button>
      </Show>
    </div>
  );
}

/** A group row with its channels, each with a mode picker. */
const GroupNotifRow: Component<{ groupId: string; name: string }> = (props) => {
  const channels = useQuery(() => channelsQuery(() => props.groupId));
  const textChannels = () => (channels.data ?? []).filter((c) => c.type === "text");
  return (
    <div
      class="border-b border-dashed border-border py-3 last:border-b-0"
      data-testid="notif-group-row"
    >
      <div class="flex items-center gap-3">
        <div class="min-w-0 flex-1">
          <Name
            class="block truncate font-body text-[13.5px] font-semibold text-ink"
            name={props.name}
          />
          <div class="fa-meta mt-[3px]">Whole group default</div>
        </div>
        <ModePicker scopeType="group" scopeId={props.groupId} />
      </div>
      <Show when={textChannels().length > 0}>
        <ul class="mt-2 flex flex-col gap-1.5 border-l border-border pl-3">
          <For each={textChannels()}>
            {(ch) => (
              <li class="flex items-center gap-3" data-testid="notif-channel-row">
                <div class="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">
                  #{ch.name ?? ch.id}
                  <span class="ml-1.5 text-[10px] text-faint">
                    ({effectiveModeFor(ch.id, props.groupId)})
                  </span>
                </div>
                <ModePicker
                  scopeType="channel"
                  scopeId={ch.id}
                  inheritedLabel="Use group default"
                />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
};

/** The "Channels & Groups" server-backed notification preferences section. */
const ChannelGroupNotificationSettings: Component = () => {
  const groups = useQuery(myGroupsQuery);
  return (
    <SettingsSection
      title="Channels & groups"
      description="Choose what each space notifies you about. Synced across your devices."
      testid="notification-scope-settings"
    >
      <div class="flex flex-col gap-1">
        <Show
          when={(groups.data ?? []).length > 0}
          fallback={
            <p class="py-3 text-xs text-faint" data-testid="notif-scope-empty">
              Join a group to set per-channel notifications.
            </p>
          }
        >
          <For each={groups.data ?? []}>
            {(grp) => <GroupNotifRow groupId={grp.id} name={grp.name} />}
          </For>
        </Show>
      </div>
    </SettingsSection>
  );
};
