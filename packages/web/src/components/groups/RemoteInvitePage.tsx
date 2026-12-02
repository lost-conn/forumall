/**
 * Joining a group on another provider from one of its invite links (§5.6,
 * §5.7 "My groups", §8.2), at `/invite/{host}/{token}` in the client of the
 * user's home provider. The other provider's join-link page sends a user who
 * has an account elsewhere here (`JoinFromHome.tsx`).
 *
 * Nothing is sent until the user asks: the page names the provider and the
 * account, and joining contacts that provider signed as the user. The join is
 * made there (`lib/remote-join.ts`); only once it has succeeded is the group's
 * pointer recorded at home. A pointer that could not be recorded is shown, never
 * dropped silently: the user is a member either way. A retry is offered unless
 * the home provider's federation policy refused it, which no retry changes.
 */
import { Navigate, useNavigate, useParams } from "@solidjs/router";
import { useQueryClient } from "@tanstack/solid-query";
import { type Component, type JSX, Show, createMemo, createSignal } from "solid-js";
import { invitePath, remoteGroupPath, routeParam } from "../../lib/app-paths.ts";
import type { GroupListSession } from "../../lib/my-groups.ts";
import {
  type RemoteInvite,
  type RemoteJoin,
  joinFailureMessage,
  pointerFailure,
  readRemoteInvite,
  recordGroupPointer,
  redeemRemoteInvite,
} from "../../lib/remote-join.ts";
import { isHomeHost } from "../../stores/channel-places.ts";
import { groupListSession } from "../../stores/provider-client.ts";
import { session } from "../../stores/session.ts";
import { groupsKeys } from "./queries.ts";
import { ErrorLine } from "./ui.tsx";

/** The route: an invite of another provider, or of this one (its own page). */
export const RemoteInviteRoute: Component = () => {
  const params = useParams();
  const invite = createMemo(() =>
    readRemoteInvite(routeParam(params.host), routeParam(params.token)),
  );
  return (
    <Show
      when={invite()}
      keyed
      fallback={
        <InviteCard>
          <p class="text-sm text-muted" data-testid="remote-invite-invalid">
            That invite address is not valid.
          </p>
        </InviteCard>
      }
    >
      {(inv) => (
        <Show when={!isHomeHost(inv.host)} fallback={<Navigate href={invitePath(inv.token)} />}>
          <RemoteInvitePage invite={inv} />
        </Show>
      )}
    </Show>
  );
};

/** A join that succeeded, waiting for its pointer. */
interface Joined {
  readonly session: GroupListSession;
  readonly join: RemoteJoin;
}

const RemoteInvitePage: Component<{ invite: RemoteInvite }> = (props) => {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [joined, setJoined] = createSignal<Joined | null>(null);
  const [retryable, setRetryable] = createSignal(true);

  const openGroup = ({ join }: Joined) =>
    navigate(remoteGroupPath(join.ref.authority, join.ref.groupId));

  /** Record the pointer; on failure, keep the join to try it again. */
  const record = async (done: Joined) => {
    try {
      await recordGroupPointer(done.session, done.join);
      setJoined(null);
      // Marked stale only: no list is shown here, the next screen reads it.
      void qc.invalidateQueries({ queryKey: groupsKeys.remoteGroups() });
      openGroup(done);
    } catch (err) {
      const failure = pointerFailure(err, done.join.ref.authority);
      setJoined(done);
      setRetryable(failure.retry);
      setError(failure.message);
    }
  };

  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await step();
    } finally {
      setBusy(false);
    }
  };

  const join = () =>
    run(async () => {
      let done: Joined;
      try {
        // The identity is the click's: an account switch meanwhile fails it.
        const listSession = groupListSession();
        done = { session: listSession, join: await redeemRemoteInvite(listSession, props.invite) };
      } catch (err) {
        setError(joinFailureMessage(err, props.invite.host));
        return;
      }
      await record(done);
    });

  const retryPointer = () => {
    const done = joined();
    if (done) void run(() => record(done));
  };

  return (
    <InviteCard>
      <div data-testid="remote-invite-page" class="flex flex-col gap-4">
        <p class="text-sm text-muted">
          You're invited to a space on{" "}
          <span class="font-mono text-ink" data-testid="remote-invite-host">
            {props.invite.host}
          </span>
          . Join it as <span class="text-ink">{session.actor}</span>?
        </p>
        <Show
          when={joined()}
          fallback={
            <button
              type="button"
              class="btn-accent"
              onClick={() => void join()}
              disabled={busy()}
              data-testid="remote-invite-join"
            >
              {busy() ? "Joining…" : "Join"}
            </button>
          }
        >
          {(done) => (
            <div class="flex gap-2">
              <Show when={retryable()}>
                <button
                  type="button"
                  class="btn-accent flex-1"
                  onClick={retryPointer}
                  disabled={busy()}
                  data-testid="remote-invite-retry-pointer"
                >
                  {busy() ? "Adding…" : "Add to my list again"}
                </button>
              </Show>
              <button
                type="button"
                class="btn-ghost"
                onClick={() => openGroup(done())}
                data-testid="remote-invite-open"
              >
                Open the space
              </button>
            </div>
          )}
        </Show>
        <ErrorLine message={error()} testid="remote-invite-error" />
      </div>
    </InviteCard>
  );
};

/** The invite screens' frame. */
const InviteCard: Component<{ children: JSX.Element }> = (props) => (
  <div class="grid min-h-screen place-items-center bg-canvas px-4">
    <div class="w-full max-w-md">
      <div class="mb-7 flex items-center gap-3">
        <span class="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br from-accent to-cyan text-lg font-bold text-white">
          F
        </span>
        <div>
          <div class="text-xl font-semibold tracking-tight text-ink">You're invited</div>
          <div class="text-xs text-faint">Join a space on another provider</div>
        </div>
      </div>
      <div class="card">{props.children}</div>
    </div>
  </div>
);
