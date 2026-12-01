/**
 * Push nudge — a slim, dismissible inline banner shown to a signed-in user who
 * could have Web Push here but does not ({@link pushPromptKind}): a quiet,
 * one-time invitation, or the question whether to turn it back on.
 *
 * It never nags: "Not now" (or refusing the browser's permission prompt) is kept.
 * A try that fails for another reason is no answer: it is reported, and the
 * banner may come back.
 */
import type { Component } from "solid-js";
import { Show, createSignal } from "solid-js";
import {
  dismissPushPrompt,
  pushPromptDismissed,
  pushWasOnForSomeone,
} from "../../lib/push-prefs.ts";
import { pushFailureText, pushPromptKind } from "../../lib/push-text.ts";
import { pushPermission } from "../../lib/push.ts";
import { disablePush, enablePush, pushStatus } from "../../stores/push-controller.ts";
import { session } from "../../stores/session.ts";
import { Icon } from "../Icon.tsx";

export const PushPromptBanner: Component = () => {
  const [closed, setClosed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  /** Why the last try failed. The banner stays, to say so. */
  const [problem, setProblem] = createSignal<string | null>(null);

  const kind = () =>
    pushPromptKind({
      status: pushStatus(),
      permission: pushPermission(),
      wasOnForSomeone: session.actor !== null && pushWasOnForSomeone(session.actor),
      dismissed: pushPromptDismissed(),
    });
  const visible = () => !closed() && (busy() || problem() !== null || kind() !== null);

  /** The user's "no", kept. After a failure it only closes the banner. */
  function decline(): void {
    const declined = kind();
    setClosed(true);
    if (declined === "invite") dismissPushPrompt();
    else if (declined === "resume") void disablePush();
  }

  async function onEnable(): Promise<void> {
    const asked = kind();
    setBusy(true);
    setProblem(null);
    try {
      const status = await enablePush();
      if (status?.kind === "on") return;
      // Refusing (or closing) the browser's prompt answers this one too.
      if (pushPermission() !== "granted") {
        if (asked === "invite") dismissPushPrompt();
        setClosed(true);
      } else {
        setProblem(pushFailureText(status));
      }
    } catch {
      setProblem(pushFailureText(null));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={visible()}>
      <section
        class="mx-3 mt-3 flex items-center gap-3 rounded-md border-[1.5px] border-border-strong bg-surface-2 px-3.5 py-2.5 md:mx-4"
        data-testid="push-prompt-banner"
        aria-label="Enable push notifications"
      >
        <span class="grid h-8 w-8 shrink-0 place-items-center rounded-md border-[1.5px] border-border bg-accent-soft text-accent">
          <Icon name="bell" size={16} />
        </span>
        <div class="min-w-0 flex-1">
          <div class="font-body text-[13.5px] font-semibold text-ink">
            {kind() === "resume"
              ? "Turn push notifications back on?"
              : "Get notified about mentions and replies"}
          </div>
          <div class="fa-meta mt-[2px]" aria-live="polite" data-testid="push-prompt-detail">
            {problem() ??
              (kind() === "resume"
                ? "They were on in this browser, and need your OK to continue."
                : "Turn on push to hear about it even when Forumall is closed.")}
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="btn-ghost px-3 py-1.5 text-[11px]"
            data-testid="push-prompt-dismiss"
            onClick={decline}
          >
            Not now
          </button>
          <button
            type="button"
            class="btn-accent px-3 py-1.5 text-[11px]"
            data-testid="push-prompt-enable"
            disabled={busy()}
            onClick={() => void onEnable()}
          >
            {busy() ? "Enabling…" : "Enable"}
          </button>
        </div>
      </section>
    </Show>
  );
};
