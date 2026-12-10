/**
 * A channel call's REST routes at the channel's provider:
 *
 * - reading the snapshot (§9.2 *Reading a call*): `GET …/call`;
 * - moderation (§9.6 *Moderation*): server mute / deafen (`PATCH
 *   …/call/participants/{userRef}`), remove (`DELETE` the same), move (`POST
 *   …/participants/{userRef}/move`) and end (`POST …/call/end`). The provider
 *   decides; a refusal throws its `OfscpHttpError` for the UI to show;
 * - whether a provider hosts calls at all (`capabilities.calls`, §9.1).
 */
import {
  type Call,
  type CallParticipant,
  type CallParticipantUpdateRequest,
  type CallSnapshotResponse,
  ProviderDiscoverySchema,
  apiPath,
} from "@forumall/shared";

import type { OfscpClient } from "../ofscp-client.ts";
import { baseUrlForHost } from "../provider.ts";

/** The channel's call, or `null` when it has none (`{ state: "inactive" }`). */
export async function fetchChannelCall(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  signal?: AbortSignal,
): Promise<Call | null> {
  const res = await client.get<CallSnapshotResponse>(
    apiPath`/api/groups/${groupId}/channels/${channelId}/call`,
    // A re-read must ask the provider: a stored answer is no snapshot (§9.2).
    { cache: "no-store", ...(signal ? { signal } : {}) },
  );
  const body = res.data as CallSnapshotResponse;
  return "id" in body && typeof body.id === "string" ? (body as Call) : null;
}

/** Server mute / deafen a participant, or lift it (`call:mute`, `call:deafen`). */
export async function moderateCallParticipant(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  user: string,
  change: CallParticipantUpdateRequest,
): Promise<CallParticipant> {
  const res = await client.patch<CallParticipant>(
    apiPath`/api/groups/${groupId}/channels/${channelId}/call/participants/${user}`,
    change,
  );
  return res.data;
}

/** Remove a participant from the call (`call:remove`; not a ban). */
export async function removeCallParticipant(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  user: string,
): Promise<void> {
  await client.delete(
    apiPath`/api/groups/${groupId}/channels/${channelId}/call/participants/${user}`,
  );
}

/** Move a participant to another `call` channel of the group (`call:move` in both). */
export async function moveCallParticipant(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  user: string,
  toChannelId: string,
): Promise<CallParticipant> {
  const res = await client.post<CallParticipant>(
    apiPath`/api/groups/${groupId}/channels/${channelId}/call/participants/${user}/move`,
    { channelId: toChannelId },
  );
  return res.data;
}

/** End the channel's call for everyone (`call:end`, else the group's `moderate`). */
export async function endChannelCall(
  client: OfscpClient,
  groupId: string,
  channelId: string,
): Promise<void> {
  await client.post(apiPath`/api/groups/${groupId}/channels/${channelId}/call/end`, {});
}

/**
 * Whether the provider at `host` hosts calls: its discovery document carries
 * `capabilities.calls` (§9.1). `false` when it cannot be read.
 */
export async function providerHostsCalls(
  host: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${baseUrlForHost(host)}/.well-known/ofscp-provider`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return false;
    const parsed = ProviderDiscoverySchema.safeParse(await res.json());
    return parsed.success && parsed.data.capabilities.calls !== undefined;
  } catch {
    return false;
  }
}
