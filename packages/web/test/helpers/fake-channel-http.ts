/**
 * A channel's REST surface (§7.2), or a DM conversation's (§7.4, with `base`
 * set to `/api/dms/{dmId}/messages`), as a `fetch` stub for an {@link OfscpClient}:
 * history paged by `seq` keyset in either direction (exclusive cursors, the
 * server's `{ seq }` cursor encoding, `nextCursor` and `prevCursor`), the
 * single-message read (`404` for a message it does not hold), and empty
 * reaction listings. Tests change `messages` to play edits, deletes and reaps,
 * read `requests` to see what the client asked, and can hold history reads at
 * a gate.
 */
import { type Message, generateKeyPair } from "@forumall/shared";
import { OfscpClient } from "../../src/lib/ofscp-client.ts";

/** A message cursor in the server's encoding (base64url JSON `{ seq }`). */
export function cursorAt(seq: number): string {
  return btoa(JSON.stringify({ seq })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function seqOf(cursor: string): number {
  return (JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/"))) as { seq: number }).seq;
}

/**
 * The message `msg_{seq}` as the provider stores it, created `seq` seconds
 * after 10:00 so that creation order is timeline order.
 */
export function messageAt(seq: number, text = `m${seq}`, author = "bob@providera.test"): Message {
  return {
    id: `msg_${seq}`,
    author,
    type: "message",
    content: { mime: "text/plain", text },
    createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, seq)).toISOString(),
  } as Message;
}

export interface FakeChannelHttp {
  client: OfscpClient;
  /** The channel's messages by `seq` (its timeline position). */
  messages: Map<number, Message>;
  /** `METHOD path?query` of every request, in order. */
  requests: string[];
  /** History reads wait for this when it is set. */
  gate: Promise<void> | null;
  /** History reads answer `500` while this is above 0, counting down. */
  failHistory: number;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": status < 300 ? "application/json" : "application/problem+json" },
  });

export function fakeChannelHttp(opts: {
  host: string;
  actor: string;
  groupId: string;
  channelId: string;
  seqs: Iterable<number>;
  /** The history path, when not the channel's (a DM conversation's). */
  base?: string;
  /** The author of the messages `seqs` stores. */
  author?: string;
}): FakeChannelHttp {
  const base = opts.base ?? `/api/groups/${opts.groupId}/channels/${opts.channelId}/messages`;
  const fake: FakeChannelHttp = {
    client: undefined as unknown as OfscpClient,
    messages: new Map([...opts.seqs].map((seq) => [seq, messageAt(seq, undefined, opts.author)])),
    requests: [],
    gate: null,
    failHistory: 0,
  };
  const history = (url: URL): Response => {
    const backward = url.searchParams.get("direction") !== "forward";
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const cursor = url.searchParams.get("cursor");
    const from = cursor === null ? null : seqOf(cursor);
    const seqs = [...fake.messages.keys()]
      .filter((s) => from === null || (backward ? s < from : s > from))
      .sort((a, b) => (backward ? b - a : a - b));
    const items = seqs.slice(0, limit);
    const first = items[0];
    const last = items.at(-1);
    return json(200, {
      items: items.map((s) => fake.messages.get(s)),
      page: {
        ...(seqs.length > limit && last !== undefined ? { nextCursor: cursorAt(last) } : {}),
        ...(first !== undefined ? { prevCursor: cursorAt(first) } : {}),
      },
    });
  };
  const fetchStub = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    fake.requests.push(`GET ${url.pathname}${url.search}`);
    if (url.pathname === base) {
      if (fake.gate) await fake.gate;
      if (fake.failHistory > 0) {
        fake.failHistory -= 1;
        return json(500, { errorCode: "internal_error", status: 500 });
      }
      return history(url);
    }
    if (url.pathname.endsWith("/reactions")) return json(200, { items: [], page: {} });
    const id = url.pathname.startsWith(`${base}/`) ? url.pathname.slice(base.length + 1) : "";
    const held = [...fake.messages.values()].find((m) => m.id === id);
    return held ? json(200, held) : json(404, { errorCode: "not_found", status: 404 });
  }) as unknown as typeof fetch;
  fake.client = new OfscpClient({
    baseUrl: `https://${opts.host}`,
    actor: opts.actor,
    keyId: "key_1",
    privateKey: generateKeyPair().privateKey,
    fetch: fetchStub,
  });
  return fake;
}
