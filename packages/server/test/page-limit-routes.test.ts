/**
 * The §7.2 `limit` query param on the paged REST listings that once parsed it
 * themselves: members, channel history, replies, reactions, the notifications
 * feed and the discovery feed. `page-query.test.ts` covers the parser;
 * `group-listings.test.ts` covers the invite and join-request listings. Each
 * listing holds 120 items, so its default size and the clamp both show.
 */
import { describe, expect, test } from "bun:test";

import { createChannel } from "../src/provider/channels.ts";
import { featureGroup } from "../src/provider/discover-features.ts";
import { createMessage } from "../src/provider/messages.ts";
import { notifyForChannelMessage } from "../src/provider/notifications-feed.ts";
import { addReaction } from "../src/provider/reactions.ts";
import {
  DOMAIN,
  type MembershipApp,
  type Signer,
  createGroup,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("page-limit-routes");

const TOTAL = 120;

interface Ctx extends MembershipApp {
  readonly owner: Signer;
  readonly groupId: string;
  readonly channelId: string;
}

async function setup(name: string): Promise<Ctx> {
  const ctx = freshApp(name, { ENABLE_DISCOVER_FEED: "true" });
  const owner = await registerUserWithKey(ctx.app, "owner");
  const { id: groupId } = await createGroup(ctx.app, owner, { name: "G", tier: "public" });
  const channel = createChannel(ctx.db, groupId, { type: "text", tier: "public" });
  return { ...ctx, owner, groupId, channelId: channel.id };
}

/** Post to the channel directly through the store; returns the message id. */
function post(ctx: Ctx, author: string, text: string, replyTo?: string): string {
  return createMessage(ctx.db, ctx.config, {
    channelId: ctx.channelId,
    groupId: ctx.groupId,
    author,
    type: "message",
    content: { text, mime: "text/plain" },
    ...(replyTo !== undefined ? { reference: { type: "reply", id: replyTo } } : {}),
  }).message.id;
}

/** Run `fn` for each of `n` items. */
function times(n: number, fn: (i: number) => void): void {
  for (let i = 0; i < n; i++) fn(i);
}

interface Listing {
  readonly name: string;
  readonly defaultSize: number;
  /** Seed {@link TOTAL} items and return the listing's path. */
  readonly seed: (ctx: Ctx) => string;
}

const messagesPath = (ctx: Ctx) => `/api/groups/${ctx.groupId}/channels/${ctx.channelId}/messages`;

const LISTINGS: readonly Listing[] = [
  {
    name: "members",
    defaultSize: 50,
    seed: (ctx) => {
      // The owner is the first member.
      times(TOTAL - 1, (i) => seedMember(ctx.db, ctx.groupId, `mem${i}@${DOMAIN}`, "member"));
      return `/api/groups/${ctx.groupId}/members`;
    },
  },
  {
    name: "messages",
    defaultSize: 50,
    seed: (ctx) => {
      times(TOTAL, (i) => post(ctx, ctx.owner.actor, `message ${i}`));
      return messagesPath(ctx);
    },
  },
  {
    name: "replies",
    defaultSize: 50,
    seed: (ctx) => {
      const parent = post(ctx, ctx.owner.actor, "root");
      times(TOTAL, (i) => post(ctx, ctx.owner.actor, `reply ${i}`, parent));
      return `${messagesPath(ctx)}/${parent}/replies`;
    },
  },
  {
    name: "reactions",
    defaultSize: 50,
    seed: (ctx) => {
      const messageId = post(ctx, ctx.owner.actor, "react to me");
      times(TOTAL, (i) =>
        addReaction(ctx.db, {
          messageId,
          channelId: ctx.channelId,
          groupId: ctx.groupId,
          author: `mem${i}@${DOMAIN}`,
          key: "👍",
          unicode: "👍",
        }),
      );
      return `${messagesPath(ctx)}/${messageId}/reactions`;
    },
  },
  {
    name: "notifications",
    defaultSize: 30,
    seed: (ctx) => {
      const author = `bob@${DOMAIN}`;
      seedMember(ctx.db, ctx.groupId, author, "member");
      times(TOTAL, (i) => {
        const text = `@owner mention ${i}`;
        notifyForChannelMessage(ctx.db, {
          text,
          author,
          sourceMessageId: post(ctx, author, text),
          channelId: ctx.channelId,
          groupId: ctx.groupId,
          localDomain: DOMAIN,
        });
      });
      return "/api/me/notifications";
    },
  },
  {
    name: "discover",
    defaultSize: 50,
    seed: (ctx) => {
      featureGroup(ctx.db, ctx.groupId, "owner");
      times(TOTAL, () =>
        createChannel(ctx.db, ctx.groupId, { type: "text", tier: "discoverable" }),
      );
      return "/api/discover";
    },
  },
];

describe("§7.2 `limit` on every listing", () => {
  for (const { name, defaultSize, seed } of LISTINGS) {
    test(`${name}: default ${defaultSize}, max 100, whole value parsed, rounded down`, async () => {
      const ctx = await setup(name);
      const path = seed(ctx);
      const size = async (limit?: string): Promise<number> => {
        const query = limit === undefined ? "" : `?limit=${encodeURIComponent(limit)}`;
        const res = await signedRequest(ctx.app, ctx.owner, "GET", `${path}${query}`);
        expect({ limit, status: res.status }).toEqual({ limit, status: 200 });
        return ((await res.json()) as { items: unknown[] }).items.length;
      };

      const expected: [limit: string | undefined, size: number][] = [
        [undefined, defaultSize],
        ["7", 7],
        // Over the maximum: clamped.
        ["1000", 100],
        // The whole string is the number, and a fraction is rounded down.
        ["2.9", 2],
        ["1.9e1", 19],
        ["1e3", 100],
        // Non-numeric: the default, as is a value that only starts with digits.
        ["", defaultSize],
        ["abc", defaultSize],
        ["7abc", defaultSize],
        ["0x10", defaultSize],
        // Non-positive, also once rounded down: the default.
        ["0", defaultSize],
        ["-3", defaultSize],
        ["0.5", defaultSize],
      ];
      const actual: typeof expected = [];
      for (const [limit] of expected) actual.push([limit, await size(limit)]);
      expect(actual).toEqual(expected);
    });
  }
});
