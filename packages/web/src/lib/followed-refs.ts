/**
 * Which channels the caller follows, and under which refs the provider lists
 * each (§7.6). One channel can be listed under another spelling than its local
 * id, or under two, when a follow predates the provider's ref rules; unfollowing
 * it means deleting every one of them, each by the spelling it is listed under.
 */
import type { Follow } from "@forumall/shared";
import { addFollow, localChannelId, removeFollow } from "./feed-api.ts";
import type { OfscpClient } from "./ofscp-client.ts";

export class FollowedRefs {
  /** Listed refs by local channel id (a remote follow's URI for itself). */
  private readonly refs = new Map<string, Set<string>>();

  /** Record the follows the provider `homeHost` lists. */
  addListed(follows: readonly Follow[], homeHost: string): void {
    for (const f of follows) this.add(localChannelId(f.channel, homeHost) ?? f.channel, f.channel);
  }

  has(channelId: string): boolean {
    return this.refs.has(channelId);
  }

  clear(): void {
    this.refs.clear();
  }

  /** Follow the channel and record the ref it is now listed under. */
  async follow(client: OfscpClient, channelId: string): Promise<void> {
    const follow = await addFollow(client, channelId);
    this.add(channelId, follow.channel);
  }

  /**
   * Unfollow the channel under its id and every recorded ref. If a delete fails,
   * the refs not yet deleted stay recorded and the channel counts as followed.
   */
  async unfollow(client: OfscpClient, channelId: string): Promise<void> {
    const refs = this.refs.get(channelId);
    for (const ref of new Set([...(refs ?? []), channelId])) {
      await removeFollow(client, ref);
      refs?.delete(ref);
    }
    this.refs.delete(channelId);
  }

  private add(channelId: string, ref: string): void {
    const refs = this.refs.get(channelId);
    if (refs) refs.add(ref);
    else this.refs.set(channelId, new Set([ref]));
  }
}
