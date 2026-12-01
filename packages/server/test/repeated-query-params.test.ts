/**
 * Repeated query parameters (OFSCP §2.5): a request, signed or not, whose query
 * gives a parameter the endpoint defines more than once is `400` (`bad_request`),
 * names compared after form-urlencoded decoding; one the endpoint does not define
 * is ignored, repeated or not. The `400` comes after authentication and after the
 * endpoint's `404` for a missing resource or one it answers as missing (§7.4,
 * §11.3).
 *
 * Every route that reads a query parameter is here, with the parameters the spec
 * defines for it. `query-params.test.ts` covers the reader itself, and that no
 * route reads a query another way.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, sign } from "@forumall/shared";

import { createChannel } from "../src/provider/channels.ts";
import { createMessage } from "../src/provider/messages.ts";
import {
  type App,
  DOMAIN,
  type MembershipApp,
  type Signer,
  createGroup,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import {
  boot,
  connectAuthenticated,
  registerUserWithKey as registerOnServer,
} from "./helpers/provider-harness.ts";

const freshApp = useMembershipApp("repeated-query-params");

/** The §7.2 paging parameters, defined by every paginated listing but the notifications feed. */
const PAGING = ["cursor", "direction", "limit"] as const;

interface World extends MembershipApp {
  readonly owner: Signer;
  readonly bob: Signer;
  /** A member of nothing, in no conversation. */
  readonly carol: Signer;
  readonly groupId: string;
  readonly channelId: string;
  readonly messageId: string;
  /** A group and channel only members can read. */
  readonly privateGroupId: string;
  readonly privateChannelId: string;
  /** The conversation of `owner` and `bob`, held in bob's inbox. */
  readonly dmId: string;
  readonly dmMessageId: string;
}

let w: World;

beforeAll(async () => {
  const ctx = freshApp("world", { ENABLE_DISCOVER_FEED: "true" });
  const owner = await registerUserWithKey(ctx.app, "owner");
  const bob = await registerUserWithKey(ctx.app, "bob");
  const carol = await registerUserWithKey(ctx.app, "carol");
  const { id: groupId } = await createGroup(ctx.app, owner, { name: "G", tier: "public" });
  const channelId = createChannel(ctx.db, groupId, { type: "text", tier: "public" }).id;
  const messageId = createMessage(ctx.db, ctx.config, {
    channelId,
    groupId,
    author: owner.actor,
    type: "message",
    content: { text: "hello", mime: "text/plain" },
  }).message.id;
  const { id: privateGroupId } = await createGroup(ctx.app, owner, {
    name: "P",
    tier: "private",
  });
  const privateChannelId = createChannel(ctx.db, privateGroupId, { type: "text" }).id;
  const dmId = deriveDmId(owner.actor, bob.actor);
  const sent = await signedRequest(ctx.app, owner, "POST", `/api/federation/dms/${dmId}/messages`, {
    clientMessageId: "cli_1",
    content: { mime: "text/plain", text: "hi bob" },
  });
  expect(sent.status).toBe(201);
  const dmMessageId = ((await sent.json()) as { id: string }).id;
  w = {
    ...ctx,
    owner,
    bob,
    carol,
    groupId,
    channelId,
    messageId,
    privateGroupId,
    privateChannelId,
    dmId,
    dmMessageId,
  };
});

interface Route {
  readonly name: string;
  readonly method: "GET" | "DELETE";
  /** The path, with no query. */
  readonly path: (w: World) => string;
  /** The caller; `null` sends the request unsigned. */
  readonly as: (w: World) => Signer | null;
  /** The parameters the spec defines for the endpoint, each with a value it accepts. */
  readonly params: Readonly<Record<string, string>>;
  /** The status of the request with each parameter given once. */
  readonly ok: number;
  /** Parameters the spec defines for other endpoints but not this one: ignored, repeated or not. */
  readonly notDefined?: readonly string[];
}

const paging = { cursor: "", direction: "forward", limit: "5" } as const;

const ROUTES: Route[] = [
  {
    name: "members",
    method: "GET",
    path: (w) => `/api/groups/${w.groupId}/members`,
    as: (w) => w.owner,
    params: paging,
    ok: 200,
  },
  {
    name: "join requests",
    method: "GET",
    path: (w) => `/api/groups/${w.groupId}/requests`,
    as: (w) => w.owner,
    params: paging,
    ok: 200,
  },
  {
    name: "invites",
    method: "GET",
    path: (w) => `/api/groups/${w.groupId}/invites`,
    as: (w) => w.owner,
    params: paging,
    ok: 200,
  },
  {
    name: "channel history (anonymous)",
    method: "GET",
    path: (w) => `/api/groups/${w.groupId}/channels/${w.channelId}/messages`,
    as: () => null,
    params: paging,
    ok: 200,
  },
  {
    name: "channel history (signed)",
    method: "GET",
    path: (w) => `/api/groups/${w.groupId}/channels/${w.channelId}/messages`,
    as: (w) => w.bob,
    params: paging,
    ok: 200,
  },
  {
    name: "channel replies",
    method: "GET",
    path: (w) => `/api/groups/${w.groupId}/channels/${w.channelId}/messages/${w.messageId}/replies`,
    as: () => null,
    params: paging,
    ok: 200,
    // The DM reply listing's `provider` (§7.4) is not the channel one's.
    notDefined: ["provider"],
  },
  {
    name: "message reactions",
    method: "GET",
    path: (w) =>
      `/api/groups/${w.groupId}/channels/${w.channelId}/messages/${w.messageId}/reactions`,
    as: () => null,
    params: paging,
    ok: 200,
  },
  {
    name: "discovery feed",
    method: "GET",
    path: () => "/api/discover",
    as: () => null,
    params: paging,
    ok: 200,
  },
  {
    name: "conversation list",
    method: "GET",
    path: () => "/api/me/dms",
    as: (w) => w.bob,
    params: paging,
    ok: 200,
  },
  {
    name: "DM history",
    method: "GET",
    path: (w) => `/api/dms/${w.dmId}/messages`,
    as: (w) => w.bob,
    params: paging,
    ok: 200,
  },
  {
    name: "DM replies",
    method: "GET",
    path: (w) => `/api/dms/${w.dmId}/messages/${w.dmMessageId}/replies`,
    as: (w) => w.bob,
    params: { ...paging, provider: DOMAIN },
    ok: 200,
  },
  {
    name: "notifications feed",
    method: "GET",
    path: () => "/api/me/notifications",
    as: (w) => w.owner,
    // §10.1 names the feed's parameters; it pages newest first, with no `direction`.
    params: { type: "mention", limit: "5", cursor: "" },
    ok: 200,
    notDefined: ["direction"],
  },
  {
    name: "notification setting delete",
    method: "DELETE",
    path: () => "/api/me/notification-settings",
    as: (w) => w.owner,
    params: { scopeType: "group", scopeId: "grp_x" },
    ok: 200,
  },
];

/** `pairs` as a query, each name and value written as given. */
function queryOf(pairs: readonly (readonly [string, string | null])[]): string {
  return pairs.map(([name, value]) => (value === null ? name : `${name}=${value}`)).join("&");
}

/** The request `route` with `query`, signed over it when the route has a caller. */
async function send(app: App, route: Route, query: string): Promise<Response> {
  const path = query === "" ? route.path(w) : `${route.path(w)}?${query}`;
  const signer = route.as(w);
  if (signer === null) return await app.request(path, { method: route.method });
  return await signedRequest(app, signer, route.method, path);
}

async function expectRepeated(res: Response, name: string): Promise<void> {
  expect(res.status).toBe(400);
  const problem = (await res.json()) as { errorCode: string; detail: string };
  expect(problem.errorCode).toBe("bad_request");
  expect(problem.detail).toContain(`\`${name}\``);
}

/** The route's own parameters, each once, as `[name, value]` pairs. */
function once(route: Route): [string, string][] {
  return Object.entries(route.params);
}

/** `name` with its first character percent-encoded: the same name once decoded. */
function encodedName(name: string): string {
  const first = name.charCodeAt(0).toString(16).toUpperCase();
  return `%${first}${name.slice(1)}`;
}

describe.each(ROUTES)("$name", (route) => {
  test("is served with each parameter once, and with unknown ones repeated", async () => {
    expect((await send(w.app, route, queryOf(once(route)))).status).toBe(route.ok);
    const unknown = queryOf([...once(route), ["foo", "1"], ["foo", "2"], ["foo", null]]);
    expect((await send(w.app, route, unknown)).status).toBe(route.ok);
    for (const name of route.notDefined ?? []) {
      const other = queryOf([...once(route), [name, "forward"], [name, "backward"]]);
      expect((await send(w.app, route, other)).status).toBe(route.ok);
    }
  });

  for (const name of Object.keys(route.params)) {
    const value = route.params[name] ?? "";
    const others = () => once(route).filter(([n]) => n !== name);

    test(`refuses \`${name}\` given twice, also with one value`, async () => {
      const twice = queryOf([...others(), [name, value], [name, value]]);
      await expectRepeated(await send(w.app, route, twice), name);
    });

    test(`refuses \`${name}\` given twice, once with a percent-encoded name`, async () => {
      const spelled = queryOf([[encodedName(name), value], ...others(), [name, value]]);
      await expectRepeated(await send(w.app, route, spelled), name);
    });

    test(`refuses \`${name}\` given twice, once without \`=\``, async () => {
      const bare = queryOf([[name, null], ...others(), [name, value]]);
      await expectRepeated(await send(w.app, route, bare), name);
    });

    test(`serves \`${name}\` repeated in another case, which is another name`, async () => {
      const other = name.toUpperCase();
      const cased = queryOf([...once(route), [other, value], [other, value]]);
      expect((await send(w.app, route, cased)).status).toBe(route.ok);
    });
  }

  test("names every parameter it refuses", async () => {
    const all = once(route);
    const res = await send(w.app, route, queryOf([...all, ...all]));
    expect(res.status).toBe(400);
    const { detail } = (await res.json()) as { detail: string };
    for (const [name] of all) expect(detail).toContain(`\`${name}\``);
  });
});

describe("the parameter a route reads", () => {
  test("is the one a percent-encoded name sets", async () => {
    // A second message, so that a limit of 1 shows.
    createMessage(w.db, w.config, {
      channelId: w.channelId,
      groupId: w.groupId,
      author: w.owner.actor,
      type: "message",
      content: { text: "again", mime: "text/plain" },
    });
    const path = `/api/groups/${w.groupId}/channels/${w.channelId}/messages`;
    const all = (await (await w.app.request(path)).json()) as { items: unknown[] };
    expect(all.items.length).toBeGreaterThan(1);
    const res = await w.app.request(`${path}?%6Cimit=1`);
    const page = (await res.json()) as { items: unknown[]; page: { nextCursor?: string } };
    expect(page.items).toHaveLength(1);
    expect(page.page.nextCursor).toBeDefined();
  });

  test("is refused whichever copy a reordered query puts first, under one signature", async () => {
    // The canonical string sorts the pairs (§4.4.2 item 4): both orders sign the same.
    // Each is signed over `limit=1&limit=2` (with its own nonce) and sent in either order.
    const path = `/api/groups/${w.groupId}/members`;
    for (const query of ["limit=1&limit=2", "limit=2&limit=1"]) {
      const { headers } = sign({
        ...w.owner,
        authority: DOMAIN,
        method: "GET",
        path,
        query: "limit=1&limit=2",
      });
      await expectRepeated(await w.app.request(`${path}?${query}`, { headers }), "limit");
    }
  });
});

describe("the order of the answers", () => {
  const twice = "limit=1&limit=2&direction=forward&direction=backward";

  test("authentication comes first", async () => {
    const members = await w.app.request(`/api/groups/${w.groupId}/members?${twice}`);
    expect(members.status).toBe(401);
    const { headers } = sign({
      ...w.owner,
      authority: DOMAIN,
      method: "GET",
      path: "/api/me/dms",
      query: "limit=1",
    });
    const forged = await w.app.request(`/api/me/dms?${twice}`, { headers });
    expect(forged.status).toBe(401);
  });

  test("a missing group's 404 comes first", async () => {
    for (const path of ["members", "requests", "invites", "channels/chn_x/messages"]) {
      const res = await signedRequest(w.app, w.owner, "GET", `/api/groups/grp_x/${path}?${twice}`);
      expect(res.status).toBe(404);
    }
  });

  test("a channel the caller cannot read answers as missing first (§11.3)", async () => {
    const base = `/api/groups/${w.privateGroupId}/channels/${w.privateChannelId}/messages`;
    for (const path of [base, `${base}/m_x/replies`, `${base}/m_x/reactions`]) {
      expect((await w.app.request(`${path}?${twice}`)).status).toBe(404);
      expect((await signedRequest(w.app, w.carol, "GET", `${path}?${twice}`)).status).toBe(404);
    }
  });

  test("a non-participant's conversation answers as unknown first (§7.4)", async () => {
    const base = `/api/dms/${w.dmId}/messages`;
    const replies = `${base}/${w.dmMessageId}/replies?provider=a&provider=b&${twice}`;
    for (const path of [`${base}?${twice}`, replies]) {
      expect((await signedRequest(w.app, w.carol, "GET", path)).status).toBe(404);
    }
  });

  test("a provider without a discovery feed answers 404 first", async () => {
    const off = freshApp("discover-off");
    expect((await off.app.request(`/api/discover?${twice}`)).status).toBe(404);
  });
});

describe("the WebSocket upgrade", () => {
  test("defines no query parameter, so repeated ones are ignored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forumall-repeated-ws-"));
    const p = boot(dir, "ws");
    try {
      const alice = await registerOnServer(p, "alice");
      const url = `${p.url}?since=1&since=2&limit=1&limit=2&limit`;
      // Resolves only once the handshake has answered `authenticated`.
      const client = await connectAuthenticated({ ...p, url }, alice);
      client.close();
    } finally {
      p.server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
