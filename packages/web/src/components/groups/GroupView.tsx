import type { Channel, Group, Member } from "@forumall/shared";
import { A } from "@solidjs/router";
import { useQuery } from "@tanstack/solid-query";
import {
  type Component,
  For,
  type JSX,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
} from "solid-js";
import { channelRights } from "../../lib/channel-rights.ts";
import { can, joinGroup, leaveGroup } from "../../lib/groups-api.ts";
import { isolatedName } from "../../lib/names.ts";
import { callView, setCallMuted } from "../../stores/call.ts";
import { homePlace } from "../../stores/channel-places.ts";
import { upsertChannel } from "../../stores/chat.ts";
import { unreadCountFor } from "../../stores/read-markers.ts";
import { session, sessionClient } from "../../stores/session.ts";
import { clearChannelRequest, pendingChannelRequest, useDockHost } from "../../stores/voice-ui.ts";
import { Icon, type IconName } from "../Icon.tsx";
import { CallRoom } from "../calls/CallRoom.tsx";
import { VoiceChannelList } from "../calls/VoiceChannelList.tsx";
import { VoiceDock } from "../calls/VoiceDock.tsx";
import { ChatView } from "../chat/ChatView.tsx";
/**
 * Group view (P8) — the "space" layout: a `pr-side` channel-list column (space
 * header w/ a dropdown for group management, grouped channels, the VOICE group
 * of `call` channels with who is in each, the voice dock while a call is held,
 * and an identity footer) beside the main pane, which holds the open channel's
 * {@link ChatView}, a `call` channel's {@link CallRoom} (or a join card / empty
 * state). Members, requests, invites,
 * and settings open as overlays from the space-header dropdown — each gated by
 * the caller's role. Non-members get a join card honoring the group's joinPolicy.
 */
import { Name } from "../shared/Name.tsx";
import { UnreadBadge } from "../shared/UnreadBadge.tsx";
import { CreateChannelModal, ManageChannelModal } from "./ChannelModals.tsx";
import { GroupAvatar } from "./GroupAvatar.tsx";
import { GroupSettingsModal } from "./GroupSettingsModal.tsx";
import { InvitesPanel } from "./InvitesPanel.tsx";
import { MembersPanel } from "./MembersPanel.tsx";
import { NotificationModeMenu } from "./NotificationModeMenu.tsx";
import { RequestsPanel } from "./RequestsPanel.tsx";
import { channelsQuery, groupQuery, membersQuery, useInvalidateGroup } from "./queries.ts";
import { ErrorLine, Modal, errorMessage } from "./ui.tsx";

/** Which management overlay is open (reached from the space-header dropdown). */
type MgmtPanel = "members" | "requests" | "invites" | null;

/** Pick the line icon for a channel by type (call channels → speaker). */
function channelIcon(type: string): IconName {
  return type === "call" || type === "voice"
    ? "speaker"
    : type === "article"
      ? "article"
      : type === "memo"
        ? "memo"
        : "hash";
}

/** Local-part of the signed-in actor for the identity footer. */
function selfName(): string {
  const a = session.actor ?? "";
  const at = a.indexOf("@");
  return at > 0 ? a.slice(0, at) : a;
}

export const GroupView: Component<{ groupId: string }> = (props) => {
  const groupId = () => props.groupId;
  const group = useQuery(() => groupQuery(groupId));
  const channels = useQuery(() => channelsQuery(groupId));
  const members = useQuery(() => membersQuery(groupId, () => true));
  const invalidate = useInvalidateGroup();

  // Seed the chat store's channel→group map for every visible channel, so the
  // space-rail per-group unread rollup (`unreadForGroup`) knows which channels
  // belong to this group even before one is opened.
  createEffect(() => {
    for (const ch of channels.data ?? []) {
      upsertChannel({
        id: ch.id,
        groupId: ch.groupId,
        name: ch.name,
        type: ch.type,
        tier: ch.tier,
      });
    }
  });

  const [menuOpen, setMenuOpen] = createSignal(false);
  const [mgmt, setMgmt] = createSignal<MgmtPanel>(null);
  const [showCreateChannel, setShowCreateChannel] = createSignal(false);
  const [manageChannel, setManageChannel] = createSignal<Channel | null>(null);
  const [openChat, setOpenChat] = createSignal<Channel | null>(null);
  // Mobile master-detail: on < md, show EITHER the channel list or the chat pane.
  // Start on the list (so the create-channel + manage controls are reachable and
  // the user picks a channel); opening one flips to the chat pane. Desktop keeps
  // both side-by-side (the responsive classes neutralize this).
  const [mobileChannels, setMobileChannels] = createSignal(true);
  const openChannel = (ch: Channel): void => {
    setOpenChat(ch);
    setMobileChannels(false);
  };
  const [showSettings, setShowSettings] = createSignal(false);
  const [joinBusy, setJoinBusy] = createSignal(false);
  const [joinError, setJoinError] = createSignal<string | null>(null);
  const [joinState, setJoinState] = createSignal<"pending" | "invite-required" | null>(null);

  const myRole = createMemo<string | undefined>(() => {
    const me = (members.data ?? []).find((m: Member) => m.user === session.actor);
    return me?.role;
  });
  const isMember = () => myRole() !== undefined;
  const isOwner = () => myRole() === "owner";
  const g = (): Group | undefined => group.data;
  const canManage = () => can("manage", myRole(), g()?.permissions);
  const canModerate = () => can("moderate", myRole(), g()?.permissions);
  // The home provider's channels are reached through the session (§8.5).
  const place = createMemo(() => (session.host ? homePlace() : null));

  const textChannels = () => (channels.data ?? []).filter((c) => c.type === "text");
  /** The channels the CHANNELS group lists (`call` channels are under VOICE). */
  const listedChannels = () => (channels.data ?? []).filter((c) => c.type !== "call");
  const roleOf = (actor: string): string | undefined =>
    (members.data ?? []).find((m: Member) => m.user === actor)?.role;

  // The voice dock lives in this column (the handoff's place for it).
  useDockHost();

  // The last text channel open, where MINIMIZE returns from a call's room.
  const [lastText, setLastText] = createSignal<Channel | null>(null);
  createEffect(() => {
    const ch = openChat();
    if (ch && ch.type !== "call") setLastText(ch);
  });
  const minimize = () => {
    const back = lastText() ?? textChannels()[0] ?? null;
    setOpenChat(back);
    if (!back) setMobileChannels(true);
  };

  // Reset the open channel when the group changes; auto-open the first text
  // channel so the space lands on a usable stream (matches the design default).
  createEffect(
    on(groupId, () => {
      setOpenChat(null);
      setMenuOpen(false);
      setMgmt(null);
    }),
  );
  createEffect(() => {
    if (!openChat() && textChannels().length > 0) setOpenChat(textChannels()[0] ?? null);
  });

  // The dock's expand button asks for a call channel of this group. After the
  // resets above: effects run in order, so this one has the last word.
  createEffect(() => {
    const request = pendingChannelRequest();
    if (!request || request.groupId !== groupId()) return;
    const ch = (channels.data ?? []).find((c) => c.id === request.channelId);
    if (!ch) return;
    clearChannelRequest();
    openChannel(ch);
  });

  const closeMenu = () => setMenuOpen(false);
  const openMgmt = (panel: MgmtPanel) => {
    setMgmt(panel);
    closeMenu();
  };

  const doJoin = async () => {
    const grp = g();
    if (!grp) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      const client = sessionClient();
      if (!client) throw new Error("not authenticated");
      const outcome = await joinGroup(client, grp.id);
      if (outcome.kind === "request") setJoinState("pending");
      else if (outcome.kind === "invite-required") setJoinState("invite-required");
      else setJoinState(null);
      invalidate(grp.id);
    } catch (err) {
      setJoinError(errorMessage(err, "Could not join the group."));
    } finally {
      setJoinBusy(false);
    }
  };

  const doLeave = async () => {
    const grp = g();
    if (!grp) return;
    closeMenu();
    if (!confirm(`Leave ${isolatedName(grp.name)}?`)) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      const client = sessionClient();
      if (!client) throw new Error("not authenticated");
      await leaveGroup(client, grp.id);
      invalidate(grp.id);
    } catch (err) {
      setJoinError(errorMessage(err, "Could not leave the group."));
    } finally {
      setJoinBusy(false);
    }
  };

  return (
    <Show
      when={!group.isLoading}
      fallback={<div class="grid flex-1 place-items-center text-sm text-muted">Loading group…</div>}
    >
      <Show
        when={g()}
        fallback={
          <div class="grid flex-1 place-items-center p-8 text-center">
            <p class="text-sm text-danger" data-testid="group-load-error">
              {group.error ? "Could not load this group." : "Group not found."}
            </p>
          </div>
        }
      >
        {(grp) => (
          <div class="flex min-h-0 flex-1">
            {/* ---- pr-side: channel list ---- */}
            <aside
              class="w-full shrink-0 flex-col border-r border-border bg-surface md:flex md:w-[244px]"
              classList={{ flex: mobileChannels(), hidden: !mobileChannels() }}
            >
              {/* Space header + management dropdown */}
              <div class="relative">
                <div class="flex items-center border-b border-border pr-2 hover:bg-surface-2">
                  <button
                    type="button"
                    class="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-[13px] text-left"
                    data-testid="space-menu-toggle"
                    aria-expanded={menuOpen()}
                    onClick={() => setMenuOpen((v) => !v)}
                  >
                    <GroupAvatar
                      name={grp().name}
                      avatar={grp().avatar}
                      class="h-6 w-6 text-[11px]"
                    />
                    <Name
                      class="truncate font-display text-[15px] font-bold tracking-tight text-ink"
                      testid="group-name-heading"
                      name={grp().name}
                    />
                    <span class="ml-auto text-muted">
                      <Icon name="chevDown" size={15} />
                    </span>
                  </button>
                  {/* Group-level notification mode picker (members only). */}
                  <Show when={isMember()}>
                    <span class="shrink-0 pl-1" data-testid="group-notif-mode">
                      <NotificationModeMenu scopeType="group" scopeId={grp().id} />
                    </span>
                  </Show>
                </div>

                <Show when={menuOpen()}>
                  <button
                    type="button"
                    class="fixed inset-0 z-20 cursor-default"
                    aria-label="Close menu"
                    onClick={closeMenu}
                  />
                  <div
                    class="absolute inset-x-2 top-full z-30 mt-1 overflow-hidden rounded-md border-[1.5px] border-border-strong bg-surface shadow-[3px_3px_0_var(--shadow-col)]"
                    data-testid="space-menu"
                  >
                    <Show when={canManage()}>
                      <SpaceMenuItem
                        icon="gear"
                        label="Group settings"
                        testid="open-settings"
                        onClick={() => {
                          setShowSettings(true);
                          closeMenu();
                        }}
                      />
                    </Show>
                    <Show when={isMember() || ["public", "discoverable"].includes(grp().tier)}>
                      <SpaceMenuItem
                        icon="users"
                        label="Members"
                        testid="tab-members"
                        onClick={() => openMgmt("members")}
                      />
                    </Show>
                    <Show when={canManage() || canModerate()}>
                      <SpaceMenuItem
                        icon="bell"
                        label="Requests"
                        testid="tab-requests"
                        onClick={() => openMgmt("requests")}
                      />
                    </Show>
                    <Show when={canManage()}>
                      <SpaceMenuItem
                        icon="link"
                        label="Invites"
                        testid="tab-invites"
                        onClick={() => openMgmt("invites")}
                      />
                    </Show>
                    <Show when={isMember() && !isOwner()}>
                      <SpaceMenuItem
                        icon="x"
                        label="Leave group"
                        testid="leave-group"
                        danger
                        onClick={doLeave}
                      />
                    </Show>
                  </div>
                </Show>
              </div>

              {/* Channels */}
              <div class="min-h-0 flex-1 overflow-auto px-2 py-2 fa-scroll">
                <div class="flex items-center gap-1.5 px-2 pt-2 pb-1">
                  <span class="eyebrow flex-1">Channels</span>
                  <Show when={canManage()}>
                    <button
                      type="button"
                      class="text-muted hover:text-ink"
                      onClick={() => setShowCreateChannel(true)}
                      data-testid="open-create-channel"
                      aria-label="New channel"
                      title="New channel"
                    >
                      <Icon name="plus" size={15} />
                    </button>
                  </Show>
                </div>

                <Show
                  when={!channels.isLoading}
                  fallback={<p class="px-2 text-sm text-muted">Loading channels…</p>}
                >
                  <Show
                    when={listedChannels().length > 0}
                    fallback={
                      <p class="px-2 text-xs text-faint" data-testid="channels-empty">
                        No channels you can see yet.
                      </p>
                    }
                  >
                    <ul class="m-0 flex list-none flex-col gap-0.5 p-0" data-testid="channels-list">
                      <For each={listedChannels()}>
                        {(ch) => (
                          <li
                            class="group flex items-center gap-[9px] rounded-md border-[1.5px] border-transparent px-[9px] py-1.5 font-mono text-[13px] transition-colors"
                            classList={{
                              "border-accent bg-accent-soft text-accent": openChat()?.id === ch.id,
                              "text-muted hover:(bg-surface-2 text-ink)": openChat()?.id !== ch.id,
                            }}
                            data-testid="channel-row"
                            data-channel-name={ch.name ?? ch.id}
                          >
                            <Icon name={channelIcon(ch.type)} size={15} />
                            <button
                              type="button"
                              class="min-w-0 flex-1 truncate text-left disabled:cursor-default"
                              data-testid="open-channel"
                              disabled={ch.type !== "text"}
                              onClick={() => ch.type === "text" && openChannel(ch)}
                            >
                              <span class="truncate" data-testid="channel-name-label">
                                {ch.name ?? ch.id}
                              </span>
                            </button>
                            <Show when={openChat()?.id !== ch.id}>
                              <UnreadBadge count={unreadCountFor(ch.id)} variant="inline" />
                            </Show>
                            <Show when={ch.tier !== "group"}>
                              <Icon name="lock" size={11} />
                            </Show>
                            <span class="opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100">
                              <NotificationModeMenu
                                scopeType="channel"
                                scopeId={ch.id}
                                groupId={ch.groupId}
                                compact
                              />
                            </span>
                            <Show when={canManage()}>
                              <button
                                type="button"
                                class="p-1 text-faint opacity-100 transition-opacity hover:text-ink md:p-0 md:opacity-0 md:group-hover:opacity-100"
                                onClick={() => setManageChannel(ch)}
                                data-testid="manage-channel"
                                aria-label="Manage channel"
                              >
                                <Icon name="gear" size={13} />
                              </button>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </Show>

                {/* Voice group: `call` channels and who is in each (§9.6). */}
                <Show when={place()}>
                  {(home) => (
                    <VoiceChannelList
                      place={home()}
                      group={grp()}
                      channels={channels.data ?? []}
                      myRole={myRole()}
                      roleOf={roleOf}
                      openId={openChat()?.id ?? null}
                      onOpen={openChannel}
                      manage={(ch) => (
                        <Show when={canManage()}>
                          <button
                            type="button"
                            class="p-1 text-faint opacity-100 transition-opacity hover:text-ink md:p-0 md:opacity-0 md:group-hover:opacity-100"
                            onClick={() => setManageChannel(ch)}
                            data-testid="manage-channel"
                            aria-label="Manage channel"
                          >
                            <Icon name="gear" size={13} />
                          </button>
                        </Show>
                      )}
                    />
                  )}
                </Show>
              </div>

              {/* Voice dock: the held call, while browsing (handoff VoiceDock).
                  Phones show the shell's floating dock instead. */}
              <div class="hidden md:block">
                <VoiceDock />
              </div>

              {/* Identity footer */}
              <div class="flex items-center gap-[9px] border-t border-border bg-surface-2 px-[11px] py-[9px]">
                <span class="fa-ava fa-ava--sm">{selfName().slice(0, 1).toUpperCase()}</span>
                <div class="min-w-0 flex-1 leading-[1.15]">
                  <div class="truncate font-body text-[13px] font-semibold text-ink">
                    {selfName()}
                  </div>
                  <div class="truncate font-mono text-[11px] text-accent">@{session.host}</div>
                </div>
                <button
                  type="button"
                  class="grid h-[30px] w-[30px] place-items-center rounded-sm text-muted hover:(bg-surface text-ink) disabled:opacity-50"
                  classList={{ "text-ember": callView().phase !== "idle" && callView().muted }}
                  title={
                    callView().phase === "idle"
                      ? "Microphone (in a call)"
                      : callView().muted
                        ? "Unmute"
                        : "Mute"
                  }
                  aria-label="Microphone"
                  disabled={callView().phase === "idle"}
                  onClick={() => setCallMuted(!callView().muted)}
                >
                  <Icon
                    name={callView().phase !== "idle" && callView().muted ? "micOff" : "mic"}
                    size={15}
                  />
                </button>
                <A
                  href="/settings"
                  class="grid h-[30px] w-[30px] place-items-center rounded-sm text-muted hover:(bg-surface text-ink)"
                  title="Settings"
                >
                  <Icon name="gear" size={15} />
                </A>
              </div>
            </aside>

            {/* ---- main pane ---- */}
            <div
              class="min-h-0 flex-1 flex-col md:flex"
              classList={{ flex: !mobileChannels(), hidden: mobileChannels() }}
            >
              {/* Mobile-only back bar to return to the channel list. */}
              <button
                type="button"
                class="flex items-center gap-1 border-b border-border px-4 py-2.5 text-left text-sm text-muted hover:text-ink md:hidden"
                onClick={() => setMobileChannels(true)}
                data-testid="mobile-back-to-channels"
              >
                <Icon name="chevLeft" size={16} />
                Channels
              </button>
              <Show when={!isMember()}>
                <JoinCard
                  group={grp()}
                  busy={joinBusy()}
                  state={joinState()}
                  error={joinError()}
                  onJoin={doJoin}
                />
              </Show>

              <Switch>
                <Match when={openChat()?.type === "call" && openChat()}>
                  {(ch) => (
                    <Show when={place()} keyed>
                      {(home) => (
                        <CallRoom
                          place={home}
                          group={grp()}
                          channel={ch()}
                          channels={channels.data ?? []}
                          myRole={myRole()}
                          roleOf={roleOf}
                          onMinimize={minimize}
                        />
                      )}
                    </Show>
                  )}
                </Match>
                <Match when={openChat()}>
                  {(ch) => (
                    <Show when={place()} keyed>
                      {(home) => {
                        const rights = () => channelRights(myRole(), g(), ch());
                        return (
                          <ChatView
                            channel={ch()}
                            place={home}
                            canPost={rights().canPost}
                            canPostMemo={rights().canPostMemo}
                            canPostArticle={rights().canPostArticle}
                            canModerate={rights().canModerate}
                          />
                        );
                      }}
                    </Show>
                  )}
                </Match>
                <Match when={true}>
                  <div class="grid flex-1 place-items-center p-8 text-center">
                    <p class="text-sm text-muted">
                      {textChannels().length > 0
                        ? "Select a channel to start."
                        : "No channels yet."}
                    </p>
                  </div>
                </Match>
              </Switch>
            </div>

            {/* ---- overlays ---- */}
            <Show when={showCreateChannel()}>
              <CreateChannelModal groupId={grp().id} onClose={() => setShowCreateChannel(false)} />
            </Show>
            <Show when={manageChannel()}>
              {(ch) => (
                <ManageChannelModal
                  groupId={grp().id}
                  channel={ch()}
                  onClose={() => setManageChannel(null)}
                />
              )}
            </Show>
            <Show when={showSettings()}>
              <GroupSettingsModal
                group={grp()}
                isOwner={isOwner}
                onClose={() => setShowSettings(false)}
              />
            </Show>
            <Show when={mgmt()}>
              <MgmtModal title={mgmtTitle(mgmt())} onClose={() => setMgmt(null)}>
                <Switch>
                  <Match when={mgmt() === "members"}>
                    <MembersPanel group={grp()} myRole={myRole} />
                  </Match>
                  <Match when={mgmt() === "requests"}>
                    <RequestsPanel group={grp()} enabled={() => canManage() || canModerate()} />
                  </Match>
                  <Match when={mgmt() === "invites"}>
                    <InvitesPanel group={grp()} enabled={canManage} />
                  </Match>
                </Switch>
              </MgmtModal>
            </Show>
          </div>
        )}
      </Show>
    </Show>
  );
};

function mgmtTitle(p: MgmtPanel): string {
  return p === "members" ? "Members" : p === "requests" ? "Join requests" : "Invites";
}

const SpaceMenuItem: Component<{
  icon: IconName;
  label: string;
  testid: string;
  danger?: boolean;
  onClick: () => void;
}> = (props) => (
  <button
    type="button"
    class="flex w-full items-center gap-2.5 px-3 py-2 text-left font-mono text-[13px] transition-colors hover:bg-surface-2"
    classList={{ "text-ink": !props.danger, "text-danger": props.danger }}
    data-testid={props.testid}
    onClick={props.onClick}
  >
    <Icon name={props.icon} size={14} />
    {props.label}
  </button>
);

/** A centered modal hosting a management panel (members / requests / invites). */
const MgmtModal: Component<{ title: string; onClose: () => void; children: JSX.Element }> = (
  props,
) => (
  <Modal title={props.title} onClose={props.onClose} size="lg" scrollable testid="mgmt-modal">
    {props.children}
  </Modal>
);

const JoinCard: Component<{
  group: Group;
  busy: boolean;
  state: "pending" | "invite-required" | null;
  error: string | null;
  onJoin: () => void;
}> = (props) => (
  <div
    class="m-6 rounded-lg border-[1.5px] border-border-strong bg-surface-2 p-4"
    data-testid="join-card"
  >
    <Switch>
      <Match when={props.state === "pending"}>
        <p class="text-sm text-accent" data-testid="join-pending">
          Your request to join is pending approval.
        </p>
      </Match>
      <Match when={props.state === "invite-required" || props.group.joinPolicy === "invite"}>
        <p class="text-sm text-muted" data-testid="join-invite-required">
          This group is invite-only. Open an invite link to join.
        </p>
      </Match>
      <Match when={true}>
        <div class="flex items-center justify-between gap-4">
          <p class="text-sm text-muted">
            {props.group.joinPolicy === "open"
              ? "You're not a member yet — join to participate."
              : "Joining this group requires approval."}
          </p>
          <button
            type="button"
            class="btn-accent px-4 py-1.5 text-xs"
            onClick={props.onJoin}
            disabled={props.busy}
            data-testid="join-group"
          >
            {props.busy
              ? "Joining…"
              : props.group.joinPolicy === "request"
                ? "Request to join"
                : "Join"}
          </button>
        </div>
      </Match>
    </Switch>
    <ErrorLine message={props.error} testid="join-error" />
  </div>
);
