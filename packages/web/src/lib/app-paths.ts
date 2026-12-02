/**
 * Paths of the app's own screens. A value is one encoded segment of the path,
 * and {@link routeParam} reads it back: the router hands parameters over as they
 * stand in the address bar, still encoded.
 */
import { apiPath, isPathSegment } from "@forumall/shared";

/** The screen of one group; the group list for an id no path can carry. */
export function groupPath(groupId: string): string {
  return isPathSegment(groupId) ? apiPath`/groups/${groupId}` : "/groups";
}

/** The screen of one DM; the inbox for an id no path can carry. */
export function dmPath(dmId: string): string {
  return isPathSegment(dmId) ? apiPath`/dms/${dmId}` : "/dms";
}

/**
 * The screen of one channel on another provider (§8.5): its provider's
 * authority, its group and its id, each one segment; Home for any that no path
 * can carry.
 */
export function remoteChannelPath(host: string, groupId: string, channelId: string): string {
  return [host, groupId, channelId].every(isPathSegment)
    ? apiPath`/remote/${host}/${groupId}/${channelId}`
    : "/";
}

/**
 * The screen of one group on another provider (§5.7 "My groups"): its
 * provider's authority and its id, each one segment; Home for either that no
 * path can carry.
 */
export function remoteGroupPath(host: string, groupId: string): string {
  return [host, groupId].every(isPathSegment) ? apiPath`/remote/${host}/${groupId}` : "/";
}

/** The redeem screen of an invite (§5.6: the token is opaque). */
export function invitePath(token: string): string {
  return apiPath`/invite/${token}`;
}

/**
 * The screen, in the client of the user's home provider, that joins with an
 * invite of the provider at `host` (§5.6, §8.2). A join link (`/invite/{token}`)
 * is a page of the provider that issued it; this one is the home client's.
 */
export function remoteInvitePath(host: string, token: string): string {
  return apiPath`/invite/${host}/${token}`;
}

/** The value of a route parameter, decoded exactly once; `undefined` if absent or malformed. */
export function routeParam(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/** Whether every escape in a screen's path is well-formed. */
export function isReadablePath(pathname: string): boolean {
  return routeParam(pathname) !== undefined;
}
