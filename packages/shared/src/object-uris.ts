/**
 * Group object URIs (spec §2.2): `https://{authority}/api/groups/{groupId}`,
 * the form in which a group is named across providers (§5.7 My groups, §6.5).
 */
import { canonicalAuthority, isCanonicalAuthority } from "./signing.ts";

/** A group named by its object URI, with the authority in canonical form. */
export interface GroupObjectRef {
  /** The canonical authority of the provider hosting the group. */
  readonly authority: string;
  /** The group's local id on that provider. */
  readonly groupId: string;
  /** The object URI spelled canonically (see {@link groupObjectUri}). */
  readonly uri: string;
}

/** `https://{authority}/api/groups/{groupId}`; local ids need no escaping (§2.2). */
export function groupObjectUri(authority: string, groupId: string): string {
  return `https://${canonicalAuthority(authority)}/api/groups/${groupId}`;
}

/**
 * Parse an (already percent-decoded) group object URI, converting its scheme
 * and authority to canonical form, or `null` when `ref` is anything else: a bare
 * local id, another scheme or kind of object, user info, a query, a fragment, a
 * trailing slash, or an authority that has no canonical form.
 */
export function parseGroupObjectUri(ref: string): GroupObjectRef | null {
  const m = /^[hH][tT][tT][pP][sS]:\/\/([^/?#@\\\s]+)\/api\/groups\/([A-Za-z0-9_-]{1,128})$/.exec(
    ref,
  );
  const [, rawAuthority, groupId] = m ?? [];
  if (rawAuthority === undefined || groupId === undefined) return null;
  const authority = canonicalAuthority(rawAuthority);
  if (!isCanonicalAuthority(authority)) return null;
  return { authority, groupId, uri: groupObjectUri(authority, groupId) };
}
