/**
 * Reading a channel call's snapshot (§9.2 *Reading a call*): `GET
 * /api/groups/{groupId}/channels/{channelId}/call` at the channel's provider.
 */
import { type Call, type CallSnapshotResponse, apiPath } from "@forumall/shared";

import type { OfscpClient } from "../ofscp-client.ts";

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
