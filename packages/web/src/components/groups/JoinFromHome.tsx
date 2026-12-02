/**
 * On a join-link page (§5.6), the way in for a user whose account is on another
 * provider: a remote actor joins by signing directly to the group's provider
 * (§5.7, §8.2), which only their home client can do, since it holds their
 * device key. So the page asks for their home provider, confirms it is one
 * (its discovery document, §3.1), and opens the invite there
 * (`RemoteInvitePage.tsx`), at the path a Forumall client serves it on.
 *
 * The page is sent without a referrer (`Referrer-Policy: no-referrer`, §5.6),
 * so the token travels only in the address the user is sent to.
 */
import { type Component, Show, createSignal } from "solid-js";
import { remoteInvitePath } from "../../lib/app-paths.ts";
import { baseUrlForHost, probeProvider } from "../../lib/provider.ts";
import { homeAuthorityOf } from "../../lib/remote-join.ts";
import { ErrorLine, errorMessage } from "./ui.tsx";

export const JoinFromHome: Component<{
  /** The canonical authority of the provider that issued the invite. */
  issuer: string;
  token: string;
  /** Where the user goes for this provider's own sign-in. */
  onSignInHere: () => void;
}> = (props) => {
  const [open, setOpen] = createSignal(false);
  const [home, setHome] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const go = async (event: SubmitEvent) => {
    event.preventDefault();
    setError(null);
    const authority = homeAuthorityOf(home());
    if (!authority) {
      setError("Enter your provider's address, such as example.com.");
      return;
    }
    if (authority === props.issuer) {
      props.onSignInHere();
      return;
    }
    setBusy(true);
    try {
      await probeProvider(authority);
      location.assign(`${baseUrlForHost(authority)}${remoteInvitePath(props.issuer, props.token)}`);
    } catch (err) {
      setError(
        `${authority} is not a provider this can join from: ${errorMessage(err, "unreachable")}`,
      );
      setBusy(false);
    }
  };

  return (
    <Show
      when={open()}
      fallback={
        <button
          type="button"
          class="text-center text-xs text-accent hover:text-accent-hi"
          onClick={() => setOpen(true)}
          data-testid="join-from-home"
        >
          My account is on another provider
        </button>
      }
    >
      <form class="flex flex-col gap-1.5" onSubmit={(e) => void go(e)}>
        <span class="text-xs font-medium text-muted">Your provider</span>
        <div class="flex gap-2">
          <input
            class="input flex-1"
            value={home()}
            onInput={(e) => setHome(e.currentTarget.value)}
            placeholder="example.com"
            disabled={busy()}
            data-testid="join-from-home-provider"
          />
          <button
            type="submit"
            class="btn-accent"
            disabled={busy()}
            data-testid="join-from-home-go"
          >
            {busy() ? "Checking…" : "Continue"}
          </button>
        </div>
        <ErrorLine message={error()} testid="join-from-home-error" />
      </form>
    </Show>
  );
};
