/** What the UI shows and says about Web Push, as a function of its real state. */
import type { PushStatus } from "./push.ts";

/**
 * The banner to show, if any. `invite` is the first-load nudge: push is available,
 * permission still un-asked, and the nudge not dismissed on this device. `resume`
 * asks whether to turn push back on, where only the user can: the account has it
 * on but the browser asks for permission again, or somebody had it on before the
 * browser recorded who. Neither is shown where push cannot be had.
 */
export function pushPromptKind(args: {
  status: PushStatus | null;
  permission: NotificationPermission;
  wasOnForSomeone: boolean;
  dismissed: boolean;
}): "invite" | "resume" | null {
  const kind = args.status?.kind;
  if (kind === "permission") return "resume";
  if (kind !== "off" || args.permission === "denied") return null;
  if (args.wasOnForSomeone) return "resume";
  return args.permission === "default" && !args.dismissed ? "invite" : null;
}

/** Why push is not on, as the message of a try that failed. */
export function pushFailureText(status: PushStatus | null): string {
  switch (status?.kind) {
    case "not_offered":
      return "This provider does not offer push notifications.";
    case "blocked":
      return "Notifications are blocked in your browser settings.";
    case "unsupported":
      return "This browser does not support push notifications.";
    case "elsewhere":
      return "This browser is no longer signed in to this account. Reload the page.";
    case "failed":
      return `Push could not be turned on. ${status.message}`;
    default:
      return "Push was not turned on.";
  }
}

/** The line under the settings toggle. `wanted`: the account has chosen push here. */
export function pushDetailText(
  status: PushStatus | null,
  wanted: boolean,
  wasOnForSomeone: boolean,
): string {
  switch (status?.kind) {
    case undefined:
      return "Checking…";
    case "unsupported":
      return "Not available on this device or in development.";
    case "blocked":
      return "Blocked — allow notifications in your browser settings to enable.";
    case "not_offered":
    case "elsewhere":
      return pushFailureText(status);
    case "permission":
      return "Off — your browser needs your permission again. Turn it on to allow it.";
    case "failed":
      return wanted
        ? `Not working yet. ${status.message} Turn it on to try again now.`
        : status.message;
    default:
      return status?.kind === "off" && wasOnForSomeone
        ? "Push was on in this browser before an update. Turn it on again for this account."
        : "Get notified on this device when the app is closed.";
  }
}
