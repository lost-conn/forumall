/**
 * The follow toggle's cache (§7.6): a channel listed under legacy spellings is
 * shown as followed and unfollowed under every spelling it is listed under.
 */
import { describe, expect, test } from "bun:test";
import { type Follow, generateKeyPair } from "@forumall/shared";

import { FollowedRefs } from "../src/lib/followed-refs.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";

const HOST = "a.test";
const follow = (channel: string): Follow => ({
  channel,
  createdAt: "2026-02-01T09:00:00Z",
  metadata: [],
});

/** A client whose requests are recorded; a DELETE of `failOn` answers 500. */
function recordingClient(failOn?: string) {
  const calls: string[] = [];
  const doFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "POST") {
      const { channel } = JSON.parse(await new Response(init.body).text()) as { channel: string };
      calls.push(`POST ${channel}`);
      return Response.json(follow(channel), { status: 201 });
    }
    const ref = decodeURIComponent(path.replace("/api/me/follows/", ""));
    if (ref === failOn) return Response.json({ detail: "boom" }, { status: 500 });
    calls.push(`${init?.method} ${ref}`);
    return new Response(null, { status: 204 });
  };
  const client = new OfscpClient({
    baseUrl: `https://${HOST}`,
    authority: HOST,
    actor: `alice@${HOST}`,
    keyId: "key_1",
    privateKey: generateKeyPair().privateKey,
    fetch: doFetch as typeof fetch,
  });
  return { client, calls };
}

describe("FollowedRefs", () => {
  const wrongGroup = `https://${HOST}/api/groups/grp_old/channels/chn_a`;

  test("unfollowing deletes the id and every listed spelling", async () => {
    const refs = new FollowedRefs();
    refs.addListed([follow("chn_a"), follow(wrongGroup), follow("chn_b")], HOST);
    const { client, calls } = recordingClient();
    await refs.unfollow(client, "chn_a");
    expect(calls).toEqual(["DELETE chn_a", `DELETE ${wrongGroup}`]);
    expect(refs.has("chn_a")).toBe(false);
    expect(refs.has("chn_b")).toBe(true);
  });

  test("a channel listed only under a legacy spelling counts as followed", () => {
    const refs = new FollowedRefs();
    refs.addListed([follow(wrongGroup)], HOST);
    expect(refs.has("chn_a")).toBe(true);
  });

  test("a failed delete keeps the channel followed, under the refs not yet deleted", async () => {
    const refs = new FollowedRefs();
    refs.addListed([follow("chn_a"), follow(wrongGroup)], HOST);
    const failing = recordingClient(wrongGroup);
    await expect(refs.unfollow(failing.client, "chn_a")).rejects.toThrow();
    expect(refs.has("chn_a")).toBe(true);

    const retry = recordingClient();
    await refs.unfollow(retry.client, "chn_a");
    expect(retry.calls).toContain(`DELETE ${wrongGroup}`);
    expect(refs.has("chn_a")).toBe(false);
  });

  test("following records the ref the provider answers with; not hydrated, the id is deleted", async () => {
    const refs = new FollowedRefs();
    const { client, calls } = recordingClient();
    await refs.follow(client, "chn_a");
    expect(refs.has("chn_a")).toBe(true);
    await refs.unfollow(client, "chn_a");
    await new FollowedRefs().unfollow(client, "chn_z");
    expect(calls).toEqual(["POST chn_a", "DELETE chn_a", "DELETE chn_z"]);
  });
});
