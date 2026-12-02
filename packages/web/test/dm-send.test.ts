/** DM send (`dm-send.ts`): one idempotency key per logical send, and `mentions` on the wire. */
import { beforeEach, describe, expect, test } from "bun:test";
import { DmUnconfirmedError } from "../src/components/dms/dm-errors.ts";
import { resendOf, retrySendDm, sendDm } from "../src/components/dms/dm-send.ts";
import { COMPOSED_MIME } from "../src/lib/content/body.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { type DmMessage, clearDms, dmThread } from "../src/stores/dms.ts";
import { DM, memBackend } from "./helpers/dm-fixtures.ts";
import { until } from "./helpers/dm-held.ts";

/**
 * Defect (B): a send used to carry TWO ids — a temporary `local_…` key for the
 * optimistic echo and a separate `clientMessageId` minted inside `sendDmMessage`
 * — so neither survived a retry. `retrySendDm` re-sent under a FRESH id, the
 * recipient's provider saw a new message, and a send that had committed without
 * acknowledging was delivered TWICE. One id per logical send fixes that: the echo
 * key IS the §7.1 idempotency key on the wire, and the retry threads it through.
 */
describe("sendDm / retrySendDm: one clientMessageId per logical send", () => {
  beforeEach(() => clearDms());

  /**
   * A client whose transport is scripted per attempt (the last entry repeats),
   * recording every request body so a test can assert what went ON THE WIRE.
   */
  const scriptedClient = (
    steps: (() => Promise<Response>)[],
  ): { client: OfscpClient; bodies: Record<string, unknown>[] } => {
    const bodies: Record<string, unknown>[] = [];
    let call = 0;
    const client = new OfscpClient({
      baseUrl: "https://h",
      fetch: ((_url: string, init?: { body?: string }) => {
        bodies.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
        const step = steps[Math.min(call, steps.length - 1)] as () => Promise<Response>;
        call += 1;
        return step();
      }) as unknown as typeof fetch,
    });
    return { client, bodies };
  };

  /** The provider's stored canonical message (201 first store / 200 duplicate). */
  const stores =
    (id: string, status = 201) =>
    () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id,
            author: "me@h",
            content: { mime: "text/plain", text: "hi" },
            createdAt: "2026-06-05T00:00:00Z",
          }),
          { status, headers: { "content-type": "application/json" } },
        ),
      );
  const rejects = (status: number) => () =>
    Promise.resolve(
      new Response(JSON.stringify({ detail: "no" }), {
        status,
        headers: { "content-type": "application/problem+json" },
      }),
    );
  const drops = () => Promise.reject(new TypeError("Failed to fetch"));
  const aborts = () => Promise.reject(new DOMException("aborted", "AbortError"));

  const args = (client: OfscpClient, sentStore: DmSentStore) => ({
    client,
    dmId: DM,
    me: "me@h",
    counterparty: "bob@h",
    text: "hi",
    sentStore,
  });

  test("the echo key IS the clientMessageId sent on the wire (not a second id)", async () => {
    const { client, bodies } = scriptedClient([stores("msg_1")]);
    const sentStore = new DmSentStore("me@h", memBackend());
    const returned = await sendDm(args(client, sentStore));

    expect(bodies).toHaveLength(1);
    expect(returned).toBe(bodies[0]?.clientMessageId as string);
    // Confirmed: the echo collapsed into ONE row carrying the canonical id.
    expect(dmThread(DM)).toHaveLength(1);
    expect(dmThread(DM)[0]?.id).toBe("msg_1");
    expect(dmThread(DM)[0]?.pending).toBe(false);
    expect(dmThread(DM)[0]?.clientMessageId).toBe(returned);
    expect(sentStore.list(DM)).toHaveLength(1);
    expect(sentStore.list(DM)[0]?.clientMessageId).toBe(returned);
  });

  test("`mentions` lists the users the text names; a bare handle is on the recipient's provider", async () => {
    const { client, bodies } = scriptedClient([stores("msg_1")]);
    const sentStore = new DmSentStore("me@h", memBackend());
    await sendDm({
      ...args(client, sentStore),
      counterparty: "bob@b.example",
      text: "ask @carol and @dave@d.example, not mail@x.example",
    });
    expect(bodies[0]?.mentions).toEqual(["carol@b.example", "dave@d.example"]);
  });

  test("the composer's mime goes on the wire and on the echo; none defaults to text/plain", async () => {
    const { client, bodies } = scriptedClient([drops]);
    const sentStore = new DmSentStore("me@h", memBackend());
    await expect(
      sendDm({ ...args(client, sentStore), text: "**hi**", mime: COMPOSED_MIME }),
    ).rejects.toBeInstanceOf(DmUnconfirmedError);
    expect(bodies[0]?.content).toEqual({ mime: "text/markdown", text: "**hi**" });
    expect(dmThread(DM)[0]?.content.mime).toBe("text/markdown");

    clearDms();
    await expect(sendDm(args(client, sentStore))).rejects.toBeInstanceOf(DmUnconfirmedError);
    expect(bodies[1]?.content).toEqual({ mime: "text/plain", text: "hi" });
  });

  test("a retry re-sends the echo under its own mime, attachments and reply pointer", async () => {
    const { client, bodies } = scriptedClient([rejects(400), stores("msg_1")]);
    const sentStore = new DmSentStore("me@h", memBackend());
    const reference = { type: "reply", id: "msg_0" };
    await expect(
      sendDm({ ...args(client, sentStore), text: "_hi_", mime: COMPOSED_MIME, reference }),
    ).rejects.toThrow(/400/);
    const echo = dmThread(DM)[0] as DmMessage;
    expect(echo.failed).toBe(true);

    const resend = resendOf(echo);
    expect(resend).toEqual({
      text: "_hi_",
      mime: "text/markdown",
      reference,
      clientMessageId: echo.clientMessageId as string,
    });
    await retrySendDm({ ...args(client, sentStore), ...(resend as NonNullable<typeof resend>) });
    expect(bodies[1]?.content).toEqual({ mime: "text/markdown", text: "_hi_" });
    expect(bodies[1]?.clientMessageId).toBe(bodies[0]?.clientMessageId);
    expect(bodies[1]?.reference).toEqual(reference);
  });

  test("a row that is not an echo has nothing to resend", () => {
    expect(
      resendOf({
        id: "msg_1",
        holder: "h",
        author: "me@h",
        content: { text: "x" },
        createdAt: "2026",
      }),
    ).toBeNull();
  });

  test("text naming nobody sends no `mentions`", async () => {
    const { client, bodies } = scriptedClient([stores("msg_1")]);
    await sendDm(args(client, new DmSentStore("me@h", memBackend())));
    expect(bodies[0] && "mentions" in bodies[0]).toBe(false);
  });

  test("a retry re-sends under the ORIGINAL clientMessageId (server dedupes)", async () => {
    // Attempt 1 dies with the outcome unknown (the server may have committed);
    // attempt 2 is answered by the idempotency guard with the FIRST message (200).
    const { client, bodies } = scriptedClient([drops, stores("msg_1", 200)]);
    const sentStore = new DmSentStore("me@h", memBackend());

    await expect(sendDm(args(client, sentStore))).rejects.toBeInstanceOf(DmUnconfirmedError);
    const echo = dmThread(DM)[0] as DmMessage;
    const originalCmid = bodies[0]?.clientMessageId as string;
    // The echo is keyed by the very id that went out — the retry has something
    // real to thread through (this is what the two-id split made impossible).
    expect(echo.clientMessageId).toBe(originalCmid);

    await retrySendDm({
      ...args(client, sentStore),
      clientMessageId: echo.clientMessageId as string,
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.clientMessageId).toBe(originalCmid);
    // One row, the canonical one: the retry's echo collapsed into the message the
    // server returned rather than leaving a duplicate behind.
    expect(dmThread(DM)).toHaveLength(1);
    expect(dmThread(DM)[0]?.id).toBe("msg_1");
    expect(sentStore.list(DM)).toHaveLength(1);
  });

  for (const status of [400, 403]) {
    test(`a ${status} marks the echo failed (the send certainly did not land)`, async () => {
      const { client } = scriptedClient([rejects(status)]);
      const sentStore = new DmSentStore("me@h", memBackend());

      await expect(sendDm(args(client, sentStore))).rejects.toThrow(new RegExp(String(status)));
      const echo = dmThread(DM)[0];
      expect(echo?.failed).toBe(true);
      expect(echo?.pending).toBe(false);
      // Nothing was stored, so nothing is retained locally either.
      expect(sentStore.list(DM)).toHaveLength(0);
    });
  }

  for (const [label, fail] of [
    ["an aborted fetch", aborts],
    ["a network drop", drops],
    ["a 5xx", rejects(500)],
  ] as const) {
    test(`${label} leaves the echo PENDING and throws DmUnconfirmedError`, async () => {
      const { client } = scriptedClient([fail]);
      const sentStore = new DmSentStore("me@h", memBackend());

      const err = await sendDm(args(client, sentStore)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DmUnconfirmedError);
      expect((err as DmUnconfirmedError).cause).toBeDefined();
      // Still "sending…" — never "failed": the message may be in the recipient's
      // inbox already, and the UI must not assert a failure it cannot observe.
      const echo = dmThread(DM)[0];
      expect(echo?.pending).toBe(true);
      expect(echo?.failed).toBeUndefined();
    });
  }
});

/**
 * §7.4: a DM names its recipient in `to` and is sent to the recipient's home
 * provider, which holds it; after a cross-provider send the sender's own (home)
 * provider gets a conversation pointer, so the conversation lists on the sender's
 * other devices too. The confirmed row is keyed by its holder.
 */
describe("sendDm: what goes to which provider", () => {
  beforeEach(() => clearDms());

  interface Seen {
    method: string;
    path: string;
    body: Record<string, unknown>;
  }
  /** A client of `host` recording each request; a POST stores `msg_1`. */
  const providerClient = (host: string): { client: OfscpClient; seen: Seen[] } => {
    const seen: Seen[] = [];
    const client = new OfscpClient({
      baseUrl: `https://${host}`,
      fetch: ((url: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? "GET";
        seen.push({
          method,
          path: new URL(url).pathname,
          body: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
        });
        if (method !== "POST") return Promise.resolve(new Response(null, { status: 204 }));
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "msg_1",
              author: "me@h",
              content: { mime: "text/plain", text: "hi" },
              createdAt: "2026-06-05T00:00:00Z",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          ),
        );
      }) as unknown as typeof fetch,
    });
    return { client, seen };
  };

  test("a cross-provider send names `to`, goes to the recipient's provider, and puts a pointer at home", async () => {
    const home = providerClient("h");
    const theirs = providerClient("b.example");
    await sendDm({
      client: home.client,
      deliveryClient: theirs.client,
      dmId: DM,
      me: "me@h",
      counterparty: "bob@b.example",
      text: "hi",
      sentStore: new DmSentStore("me@h", memBackend()),
    });
    expect(theirs.seen.map((r) => [r.method, r.path])).toEqual([
      ["POST", `/api/federation/dms/${DM}/messages`],
    ]);
    expect(theirs.seen[0]?.body.to).toBe("bob@b.example");
    await until(() => home.seen.length === 1);
    expect(home.seen.map((r) => [r.method, r.path])).toEqual([["PUT", `/api/me/dms/${DM}`]]);
    expect(home.seen[0]?.body.with).toBe("bob@b.example");
    expect((home.seen[0]?.body.lastMessage as { id?: string } | undefined)?.id).toBe("msg_1");
    // The message is the recipient's provider's: keyed by it, not by home.
    expect(dmThread(DM).map((m) => [m.holder, m.id])).toEqual([["b.example", "msg_1"]]);
  });

  test("a same-provider send names `to` too and needs no pointer of its own", async () => {
    const home = providerClient("h");
    await sendDm({
      client: home.client,
      dmId: DM,
      me: "me@h",
      counterparty: "bob@h",
      text: "hi",
      sentStore: new DmSentStore("me@h", memBackend()),
    });
    expect(home.seen.map((r) => [r.method, r.path])).toEqual([
      ["POST", `/api/federation/dms/${DM}/messages`],
    ]);
    expect(home.seen[0]?.body.to).toBe("bob@h");
    // The provider records the pointer itself on delivery (§7.4): no PUT follows.
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
    expect(home.seen).toHaveLength(1);
    expect(dmThread(DM).map((m) => [m.holder, m.id])).toEqual([["h", "msg_1"]]);
  });
});
