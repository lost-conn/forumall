/**
 * Invite redeem page (P8, §5.6) at `/invite/{token}`.
 *
 *  - Signed-in user: redeem via `POST /api/invites/{token}/redeem` → becomes a
 *    member, then routes into the group.
 *  - Signed-out user: offer a **guest** path — generate a keypair in-browser and
 *    provision a guest account via `POST /api/invites/{token}/guest` (only works
 *    if the invite `grantsGuest`); or signing in here first (`?sign-in=1`, the
 *    sign-in screen in place of the page, after which the invite is redeemed);
 *    or, for an account on another provider, a way to the join at home
 *    (`JoinFromHome`, §8.2). We don't know the invite's `grantsGuest` flag up front (it isn't
 *    publicly readable), so we attempt the guest flow and surface the server's
 *    verdict.
 */
import { canonicalAuthority } from "@forumall/shared";
import { useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { type Component, Show, createEffect, createSignal, on, onMount } from "solid-js";
import { groupPath, routeParam } from "../../lib/app-paths.ts";
import { redeemInvite } from "../../lib/groups-api.ts";
import { loadProviderHost, probeProvider } from "../../lib/provider.ts";
import { doRedeemGuest } from "../../stores/auth-controller.ts";
import { isAuthenticated, provider, sessionClient, setProvider } from "../../stores/session.ts";
import { AuthScreen } from "../AuthScreen.tsx";
import { JoinFromHome } from "./JoinFromHome.tsx";
import { useInvalidateGroup } from "./queries.ts";
import { ErrorLine, errorMessage } from "./ui.tsx";

/** Resolve the provider host for the guest flow: the chosen one, else the origin. */
function hostForGuest(): string {
  return (
    provider()?.host ?? loadProviderHost() ?? (typeof location !== "undefined" ? location.host : "")
  );
}

export const InviteRedeemPage: Component = () => {
  const params = useParams<{ token: string }>();
  const token = () => routeParam(params.token) ?? "";
  const navigate = useNavigate();
  const invalidate = useInvalidateGroup();
  // Signing in here first: a history entry of its own, so Back returns to the invite.
  const [search, setSearch] = useSearchParams<{ "sign-in"?: string }>();
  const signingIn = () => search["sign-in"] === "1";
  const signIn = () => setSearch({ "sign-in": "1" });

  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [displayName, setDisplayName] = createSignal("");
  const [autoTried, setAutoTried] = createSignal(false);

  // For a signed-in user, redeem immediately on mount.
  onMount(async () => {
    if (isAuthenticated()) {
      await redeemAsMember();
    }
    setAutoTried(true);
  });

  // Signed in from this page: the invite is what they came for, so redeem it.
  // Only then: a guest join signs in too, and goes on into the group by itself.
  createEffect(
    on(
      isAuthenticated,
      (authenticated) => {
        if (!authenticated || !signingIn()) return;
        setSearch({ "sign-in": undefined }, { replace: true });
        void redeemAsMember();
      },
      { defer: true },
    ),
  );

  const redeemAsMember = async () => {
    setBusy(true);
    setError(null);
    try {
      const client = sessionClient();
      if (!client) throw new Error("not authenticated");
      const result = await redeemInvite(client, token());
      invalidate(result.groupId);
      navigate(groupPath(result.groupId));
    } catch (err) {
      setError(errorMessage(err, "Could not redeem this invite."));
    } finally {
      setBusy(false);
    }
  };

  const redeemAsGuest = async () => {
    setBusy(true);
    setError(null);
    try {
      let host = hostForGuest();
      // Make sure a provider is confirmed so the guest session has a real host.
      if (!provider() && host) {
        try {
          setProvider(await probeProvider(host));
          host = provider()?.host ?? host;
        } catch {
          /* fall through with the raw host */
        }
      }
      const { groupId } = await doRedeemGuest({
        host,
        token: token(),
        ...(displayName().trim() ? { displayName: displayName().trim() } : {}),
      });
      invalidate(groupId);
      navigate(groupPath(groupId));
    } catch (err) {
      setError(errorMessage(err, "Could not join as a guest."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show
      when={!signingIn() || isAuthenticated()}
      fallback={
        <AuthScreen notice="Sign in or create an account, and you'll join this space with the invite right after." />
      }
    >
      <div class="grid min-h-screen place-items-center bg-canvas px-4">
        <div class="w-full max-w-md" data-testid="invite-redeem-page">
          <div class="mb-7 flex items-center gap-3">
            <span class="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br from-accent to-cyan text-lg font-bold text-white">
              F
            </span>
            <div>
              <div class="text-xl font-semibold tracking-tight text-ink">You're invited</div>
              <div class="text-xs text-faint">Join a Forumall group</div>
            </div>
          </div>

          <div class="card flex flex-col gap-4">
            <Show
              when={isAuthenticated()}
              fallback={
                <>
                  <p class="text-sm text-muted">
                    Join without an account as a <span class="text-ink">guest</span>, or sign in
                    first to join with your handle.
                  </p>
                  <label class="flex flex-col gap-1.5">
                    <span class="text-xs font-medium text-muted">
                      Display name <span class="text-faint">(optional)</span>
                    </span>
                    <input
                      class="input"
                      value={displayName()}
                      onInput={(e) => setDisplayName(e.currentTarget.value)}
                      placeholder="Guest"
                      disabled={busy()}
                      data-testid="guest-display-name"
                    />
                  </label>
                  <button
                    type="button"
                    class="btn-accent"
                    onClick={redeemAsGuest}
                    disabled={busy()}
                    data-testid="redeem-as-guest"
                  >
                    {busy() ? "Joining…" : "Join as guest"}
                  </button>
                  <button
                    type="button"
                    class="text-center text-xs text-accent hover:text-accent-hi"
                    onClick={signIn}
                    data-testid="invite-sign-in"
                  >
                    I have an account — sign in
                  </button>
                  <JoinFromHome
                    issuer={canonicalAuthority(hostForGuest())}
                    token={token()}
                    onSignInHere={signIn}
                  />
                </>
              }
            >
              <p class="text-sm text-muted" data-testid="redeem-as-member-status">
                <Show when={busy()} fallback="Redeeming your invite…">
                  Redeeming your invite…
                </Show>
              </p>
              <Show when={autoTried() && !busy() && error()}>
                <button
                  type="button"
                  class="btn-accent"
                  onClick={redeemAsMember}
                  data-testid="retry-redeem"
                >
                  Try again
                </button>
              </Show>
            </Show>

            <ErrorLine message={error()} testid="invite-redeem-error" />
          </div>
        </div>
      </div>
    </Show>
  );
};
