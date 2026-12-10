/**
 * The ICE servers a call session carries (§9.4 *ICE servers*): every
 * `call.joined` (and, later, `call.moved`) MUST include `iceServers`. Empty
 * until the STUN/TURN configuration lands (Calls card 2), which fills this from
 * config with TURN credentials scoped to the participant and the call (§9.4,
 * §9.9).
 */
import type { IceServer } from "@forumall/shared";

import type { Config } from "../config.ts";

/** The ICE servers for `session`'s participation in call `callId`. */
export function iceServersFor(
  _config: Config,
  _call: { readonly callId: string; readonly session: string; readonly user: string },
): IceServer[] {
  return [];
}
