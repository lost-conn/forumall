/**
 * What an Inbox row says of a feed entry (§10.1) and where it leads: a channel
 * entry to its group, a `missedCall` to its conversation.
 */
import type { FeedNotification } from "@forumall/shared";

import { dmPath, groupPath } from "../../lib/app-paths.ts";

/** What a feed entry's row says under its author's name. */
export function notificationLabel(n: FeedNotification): string {
  switch (n.type) {
    case "mention":
      return "mentioned you";
    case "message":
      return "posted a message";
    case "missedCall":
      return n.video ? "Missed video call" : "Missed voice call";
    default:
      return "replied to you";
  }
}

/** Where a feed entry leads: a missed call to its conversation, the rest to their group. */
export function notificationTarget(n: FeedNotification): string {
  return n.type === "missedCall" ? dmPath(n.dmId) : groupPath(n.groupId);
}
