/**
 * The `avatar` member of a group settings save (spec §5.5, *Setting a group's
 * avatar*). Clients SHOULD send `avatar` only to change it: re-sending the
 * value the group was read with is no change, but a stale copy could undo
 * another manager's newer avatar, or be refused by the checks. So the member
 * is sent only when the field differs from the group as read: the new URL, or
 * `null` to remove the avatar.
 */
import type { GroupUpdateRequest } from "@forumall/shared";

/** The `avatar` change of a save, or why it cannot be made. */
export type AvatarEdit =
  | { readonly ok: true; readonly patch: Pick<GroupUpdateRequest, "avatar"> }
  | { readonly ok: false; readonly error: string };

/**
 * The `avatar` member to send for a group read with `original` (absent when it
 * had none) whose settings field now holds `edited` (`""` = no avatar).
 */
export function avatarEdit(original: string | undefined, edited: string): AvatarEdit {
  const next = edited.trim();
  if (next === (original ?? "")) return { ok: true, patch: {} };
  if (next === "") return { ok: true, patch: { avatar: null } };
  if (!/^https:\/\//.test(next)) return { ok: false, error: "Avatar must be an https:// URL." };
  return { ok: true, patch: { avatar: next } };
}
