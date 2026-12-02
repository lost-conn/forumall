/**
 * What the provider sends when it acts as a client: no body on a `GET` or `HEAD`
 * (spec §2.5), read off a raw socket for the federation fetches, and no signature
 * on an attachment `GET` (§5.8). Forumall fetches no attachment at all, for a user
 * or as itself, which is what the last test asserts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net, { type AddressInfo, type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentSchema,
  type Group,
  HEADER,
  type Message,
  deriveDmId,
  sign,
} from "@forumall/shared";

import { RemoteDiscoveryCache } from "../src/provider/federation/discovery-cache.ts";
import { guardedFetch } from "../src/provider/federation/egress-guard.ts";
import { type FederationFetch, federationGet } from "../src/provider/federation/http.ts";
import { RemoteUserKeysCache } from "../src/provider/federation/user-keys-cache.ts";
import { scrapeKnownProviders } from "../src/provider/known-providers.ts";
import { egressCheck } from "../src/provider/push-egress-check.ts";
import { type FedUser, registerOn } from "./helpers/federation-users.ts";
import { withRecordingGlobalFetch } from "./helpers/global-fetch-recorder.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

const SIGNING_HEADERS = Object.values(HEADER);

let tmp: string;
let fed: Federation;
let receiver: Server;
/** All the bytes each connection sent. */
let received: string[] = [];
/** The guard every request of the provider passes, its `fetch` over http to the socket. */
let toSocket: FederationFetch;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-client-requests-"));
  fed = startFederation(tmp);
  receiver = createServer((socket) => {
    let text = "";
    let answered = false;
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (answered || !text.includes("\r\n\r\n")) return;
      answered = true;
      // Wait a moment for a body sent after the head before answering.
      setTimeout(() => {
        received.push(text);
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }, 50);
    });
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  const { port } = receiver.address() as AddressInfo;
  toSocket = (_domain, req) => {
    const url = req.url.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`);
    return guardedFetch(req, {
      resolve: () => Promise.resolve(["192.0.43.8"]),
      fetch: (guarded, init) => fetch(new Request(url, guarded), init),
    });
  };
});
afterAll(() => {
  receiver.close();
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  received = [];
});

/** Assert the one request received is an unsigned `GET` of `path` with no body. */
function expectBareGet(path: string): void {
  expect(received).toHaveLength(1);
  const [head = "", ...rest] = (received[0] ?? "").split("\r\n\r\n");
  expect(head.split("\r\n")[0]).toBe(`GET ${path} HTTP/1.1`);
  expect(rest.join("\r\n\r\n")).toBe("");
  expect(head).not.toMatch(/^(?:transfer-encoding|content-length: *[1-9])/im);
  for (const name of SIGNING_HEADERS) expect(head.toLowerCase()).not.toContain(name.toLowerCase());
}

describe("a GET or HEAD has no body, and no signature (§2.5)", () => {
  test("the keys of a remote user", async () => {
    const cache = new RemoteUserKeysCache({ federationFetch: toSocket });
    await cache.lookupActorKey("bob@b.test", "dk_1");
    expectBareGet("/.well-known/ofscp/users/bob/keys");
  });

  test("a peer's discovery document", async () => {
    const cache = new RemoteDiscoveryCache({ federationFetch: toSocket });
    await cache.lookupProviderKey("b.test", "pk_1");
    expectBareGet("/.well-known/ofscp-provider");
  });

  test("a peer's known providers", async () => {
    await scrapeKnownProviders(fed.a.db, fed.a.config, "b.test", toSocket);
    expectBareGet("/api/providers");
  });

  test("any other GET of a peer", async () => {
    await federationGet("b.test", "https://b.test/x?y=1", { headers: { accept: "a/b" } }, toSocket);
    expectBareGet("/x?y=1");
  });

  test("the push egress probe, a HEAD of each push service", async () => {
    // Offline: only the `fetch` half of the probe runs.
    const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([]);
    const connect = spyOn(net, "connect").mockImplementation(() => {
      throw new Error("offline");
    });
    const sent: Request[] = [];
    try {
      const respond = (request: Request) => {
        sent.push(request);
        return new Response(null, { status: 204 });
      };
      const run = () => egressCheck("ipv4first", [], false, 1000).catch(() => undefined);
      await withRecordingGlobalFetch(respond, run);
    } finally {
      dns.mockRestore();
      connect.mockRestore();
    }
    expect(sent.map(({ method, url }) => [method, url])).toEqual([
      ["HEAD", "https://fcm.googleapis.com/"],
      ["HEAD", "https://updates.push.services.mozilla.com/"],
    ]);
    for (const request of sent) {
      expect(await request.text()).toBe("");
      for (const name of SIGNING_HEADERS) expect(request.headers.has(name)).toBe(false);
    }
  });
});

describe("an attachment", () => {
  /** A request signed by `who`, given to `p` in process: it makes no `fetch` of its own. */
  async function send(p: Provider, who: FedUser, method: string, path: string, value?: unknown) {
    const body = value === undefined ? "" : JSON.stringify(value);
    const { headers } = sign({ ...who, authority: p.domain, method, path, body });
    const res = await p.app.request(path, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body !== "" ? { body } : {}),
    });
    expect({ path, ok: res.ok }).toEqual({ path, ok: true });
    return res;
  }

  test("of a remote user, in a DM, a channel or a reaction, is not fetched", async () => {
    const { a, b } = fed;
    const [alice, bob] = [await registerOn(a, "alice"), await registerOn(b, "bob")];
    const fields = [["target", a.domain]] as const;
    const uploaded = await uploadMedia(b.app, bob, pngHeader(8, 8), "a.png", "image/png", fields, [
      { name: "thumbnail", filename: "p.png", mime: "image/png", bytes: pngHeader(16, 9) },
    ]);
    expect(uploaded.status).toBe(201);
    const att = AttachmentSchema.parse(await uploaded.json());

    const made = await send(a, alice, "POST", "/api/groups", {
      name: "G",
      tier: "public",
      joinPolicy: "open",
    });
    const { id: groupId } = (await made.json()) as Group;
    const channel = await send(a, alice, "POST", `/api/groups/${groupId}/channels`, {
      name: "general",
      type: "text",
    });
    const { id: channelId } = (await channel.json()) as { id: string };

    const real = globalThis.fetch;
    const { result, urls } = await withRecordingGlobalFetch(
      (request) => {
        for (const name of SIGNING_HEADERS) expect(request.headers.has(name)).toBe(false);
        return real(request);
      },
      async () => {
        const message = { content: { mime: "text/plain", text: "hi" }, attachments: [att] };
        const dm = `/api/federation/dms/${deriveDmId(bob.actor, alice.actor)}/messages`;
        const sent = await send(a, bob, "POST", dm, { clientMessageId: "k1", ...message });
        const { id } = (await sent.json()) as Message;
        await send(a, bob, "PUT", `${dm}/${id}/reactions/wave`, { image: att.url });

        await send(a, bob, "POST", `/api/groups/${groupId}/join`);
        const posts = `/api/groups/${groupId}/channels/${channelId}/messages`;
        const post = await send(a, bob, "POST", posts, { clientMessageId: "k2", ...message });
        // Served as sent to a reader, still without a fetch.
        await send(a, alice, "GET", posts);
        // Anything the sends left to run in the background.
        await Bun.sleep(50);
        return (await post.json()) as Message;
      },
    );
    expect(result.attachments).toEqual([att]);
    // bob's keys were fetched, so the requests of `a` do pass here; nothing else was.
    const paths = urls.map((url) => new URL(url).pathname);
    expect([...new Set(paths)]).toEqual(["/.well-known/ofscp/users/bob/keys"]);
  });
});
