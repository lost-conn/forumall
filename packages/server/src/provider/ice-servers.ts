import type { IceServer } from "@forumall/shared";
/**
 * The ICE servers a call session carries (§9.4 *ICE servers*): every
 * `call.joined` (and, later, `call.moved`) MUST include `iceServers`. They are
 * the operator's static list (`ICE_SERVERS`) plus, when `TURN_URLS` and
 * `TURN_SECRET` are set, one TURN entry with credentials minted for this
 * participant in coturn's `use-auth-secret` form (the TURN REST API):
 *
 *     username   = "<unixExpiry>:<actor>"
 *     credential = base64(HMAC-SHA1(TURN_SECRET, username))
 *
 * §9.9 wants a TURN credential to expire shortly after the participation ends.
 * A participation has no fixed end, so the credential is bounded by
 * `TURN_TTL_SECONDS` from the moment it is issued (a long call that outlives it
 * needs a re-join or resume, which issues a fresh one); a participant who
 * leaves early keeps a valid credential until then. Accepted as TTL-bounded.
 */
import { hmac } from "@noble/hashes/hmac";
import { sha1 } from "@noble/hashes/legacy";

import type { Config } from "../config.ts";

/** The clock the TURN expiry reads, as epoch ms; injected by tests. */
export type NowMs = () => number;

/** The coturn `use-auth-secret` credential for `actor`, valid until `now + ttl`. */
export function turnCredential(
  secret: string,
  actor: string,
  ttlSeconds: number,
  now: NowMs = Date.now,
): { readonly username: string; readonly credential: string } {
  const expiry = Math.floor(now() / 1000) + ttlSeconds;
  const username = `${expiry}:${actor}`;
  const enc = new TextEncoder();
  const mac = hmac(sha1, enc.encode(secret), enc.encode(username));
  return { username, credential: Buffer.from(mac).toString("base64") };
}

/** The ICE servers for `session`'s participation in call `callId`. */
export function iceServersFor(
  config: Pick<Config, "iceServers" | "turn">,
  call: { readonly callId: string; readonly session: string; readonly user: string },
  now: NowMs = Date.now,
): IceServer[] {
  const servers: IceServer[] = config.iceServers.map((s) => ({ ...s }));
  const { turn } = config;
  if (turn) {
    servers.push({
      urls: [...turn.urls],
      ...turnCredential(turn.secret, call.user, turn.ttlSeconds, now),
    });
  }
  return servers;
}
