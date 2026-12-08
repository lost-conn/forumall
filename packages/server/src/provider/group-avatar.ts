/**
 * A group's `avatar` (spec §5.5, *Setting a group's avatar*): what a `Group`
 * shows for the stored value, and the checks on one sent with `POST` or
 * `PATCH /api/groups`.
 *
 * A client uploads the image at its user's home provider with the group's
 * provider as the upload's `target`, then sends the attachment's `url`. So for
 * a local caller the avatar is a local upload here, checked as a user's avatar
 * is (§6.3, `PATCH /api/me/profile`): one of this provider's uploads, by the
 * caller, an image, local; stored as the URL issued for it now, which is stable
 * (Forumall mints no short-lived URLs). A remote caller (a remote member who
 * holds `manage`) uploads at its own home provider, so a URL this provider does
 * not host is accepted from it (a MAY) and stored as sent; this provider then
 * cannot tell who uploaded it. A URL this provider does host is held to the
 * same checks whoever sends it, so nobody can make a group reference another
 * user's upload, which that user could then not withdraw (§5.8 *Revocation*).
 *
 * The value the provider returns for the group, re-sent as an exact string, is
 * no change: it skips the checks and keeps the stored value, so a client that
 * sends back the group it last read, with an unrelated edit, is not refused for
 * an avatar another manager set.
 *
 * The check and the store that follows it must run in one synchronous stretch
 * (no `await` between them), which is what keeps the media sweeper from
 * removing the upload in between (`provider/media-sweeper.ts`).
 */
import { HttpsUriSchema } from "@forumall/shared";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { AppError } from "../http/errors.ts";
import { hostedUrl, isOwnMediaUrl } from "./media-url.ts";
import { hostedMediaRowForUrl, isLocalUpload, mediaUrl, remoteUploadReason } from "./media.ts";

/** Who is setting the avatar. */
export interface AvatarCaller {
  /** Canonical `handle@domain` of the signer. */
  readonly actor: string;
  /** Whether the signer is a user of this provider (`localHandle` is set). */
  readonly local: boolean;
}

/**
 * Whether `value` is an absolute `https` URL: written as the `Group` schema
 * requires (`HttpsUriSchema`, a leading `https://`), so that every value
 * returned also parses as a `Group`, and one the URL parser reads as `https`.
 */
function isHttpsUrl(value: string): boolean {
  return (
    HttpsUriSchema.safeParse(value).success &&
    URL.canParse(value) &&
    new URL(value).protocol === "https:"
  );
}

/**
 * The `avatar` a `Group` carries for the stored `value`, or `undefined` for
 * none. A stored value that is not an `https` URL (one stored before these
 * rules) is never returned (§5.5); migration 0057 clears such values.
 */
export function shownGroupAvatar(value: string | null): string | undefined {
  return value !== null && isHttpsUrl(value) ? value : undefined;
}

function refuse(detail: string): never {
  throw AppError.badRequest({ detail });
}

/**
 * What to store for the requested `avatar` of a group whose stored avatar is
 * `stored` (`null` for a group being created): `undefined` to leave it as it
 * is, `null` to remove it, or the URL to store. Throws a `400`
 * {@link AppError} when a check fails, before anything is changed.
 */
export function checkedGroupAvatar(
  db: Db,
  config: Config,
  caller: AvatarCaller,
  requested: string | null | undefined,
  stored: string | null,
): string | null | undefined {
  if (requested === undefined || requested === null) return requested;
  // Exactly the value this provider returns for the group: no change.
  if (requested === shownGroupAvatar(stored)) return undefined;
  if (!isHttpsUrl(requested)) refuse("avatar must be an https URL");

  const hosted = hostedMediaRowForUrl(db, config, requested);
  if (hosted === null) {
    // The upload's URL with a query or fragment: not the attachment's `url`
    // (§5.5 step 2), as for a user's avatar (§6.3).
    if (hostedUrl(db, requested) !== null) {
      refuse("avatar must be the upload's url, without a query or fragment");
    }
    // A URL on this provider's media path that names no upload it stores (a
    // removed one, say) is not one it can accept, nor one it may send viewers
    // to as if it were another provider's.
    if (isOwnMediaUrl(config, requested)) refuse("avatar: not an upload on this provider");
    if (caller.local) {
      refuse("avatar must be a URL this provider hosts (upload it with POST /api/media)");
    }
    return requested;
  }
  if (hosted.owner !== caller.actor) {
    refuse("avatar: uploaded by another user; upload the image yourself with POST /api/media");
  }
  if (!hosted.mime.startsWith("image/")) refuse("avatar must be an image (image/*)");
  if (!isLocalUpload(hosted)) refuse(`avatar must not be ${remoteUploadReason(hosted)}`);
  return mediaUrl(config, hosted.id);
}
