/** The §5.1.1 rule on control characters, for every route that sets a person's name. */
import { hasControlCharacter } from "@forumall/shared";

import { AppError } from "./errors.ts";

/**
 * Throw a `400` when `name`, the value of the body's `field`, contains a control
 * character. It binds a name as it is set: one already stored is never checked.
 */
export function refuseControlCharacters(field: string, name: string | undefined): void {
  if (name !== undefined && hasControlCharacter(name)) {
    throw AppError.badRequest({ detail: `\`${field}\` must not contain a control character` });
  }
}
