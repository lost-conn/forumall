/**
 * The client never sends a reaction `image` (§5.8, §7.1).
 *
 * §12 makes the client upload a reaction's `image` to its home provider with
 * the message reacted to as its `target`, and re-upload it for any other
 * provider. This client offers no image reactions, so those clauses hold only
 * because no reaction it sends carries an `image`. These tests pin that: each
 * way it adds a reaction sends exactly the fields listed here, and those are
 * the only places in its source that send one. A change that adds an image
 * must first give it a targeted upload (`lib/pending-uploads.ts`), then update
 * these tests and the §12 coverage map entry (`server/test/checklist/client.ts`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { generateKeyPair } from "@forumall/shared";
import { addReactionCmd } from "../src/components/chat/chat-controller.ts";
import { addDmReaction } from "../src/lib/dm-api.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";

/** A WS client that records the commands handed to it instead of sending them. */
class RecordingWs extends OfscpWsClient {
  readonly commands: { type: string; data: Record<string, unknown> }[] = [];
  override send(type: string, data: Record<string, unknown>): string {
    this.commands.push({ type, data });
    return `frame-${this.commands.length}`;
  }
}

function recordingWs(): RecordingWs {
  return new RecordingWs({
    host: "a.test",
    actor: "alice@a.test",
    keyId: "key_1",
    privateKey: generateKeyPair().privateKey,
    url: "ws://a.test/api/ws",
    autoReconnect: false,
  });
}

describe("a channel reaction (`reaction.add`)", () => {
  const target = { groupId: "grp_1", channelId: "chn_1", messageId: "msg_1" };

  test("names the message and the key, and nothing else", () => {
    const ws = recordingWs();
    addReactionCmd({ ws, ...target, key: "heart" });
    expect(ws.commands).toEqual([{ type: "reaction.add", data: { ...target, key: "heart" } }]);
  });

  test("with an emoji, adds only its `unicode`", () => {
    const ws = recordingWs();
    addReactionCmd({ ws, ...target, key: "heart", unicode: "❤️" });
    expect(ws.commands).toEqual([
      { type: "reaction.add", data: { ...target, key: "heart", unicode: "❤️" } },
    ]);
  });
});

test("a DM reaction's `PUT` body is empty: no `image`", async () => {
  const bodies: unknown[] = [];
  const recordBody = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    bodies.push(init?.body);
    return Response.json({});
  };
  const client = new OfscpClient({
    baseUrl: "https://a.test",
    fetch: Object.assign(recordBody, { preconnect: fetch.preconnect }),
  });
  for (const route of ["home", "federation"] as const) {
    await addDmReaction({ client, route }, "dm_1", "msg_1", "heart");
  }
  expect(bodies).toEqual(["{}", "{}"]);
});

/** Every source file of the client, relative to `src`. */
function sourceFiles(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path, root);
    return /\.tsx?$/.test(entry.name) ? [relative(root, path)] : [];
  });
}

test("reactions are sent from those functions only", () => {
  const src = join(import.meta.dir, "../src");
  // A `reaction.add` command, or a path to a reaction (`…/reactions/{key}`).
  const sends = /"reaction\.add"|\/reactions\/\$\{/g;
  const found: Record<string, number> = {};
  for (const file of sourceFiles(src)) {
    const count = readFileSync(join(src, file), "utf8").match(sends)?.length ?? 0;
    if (count > 0) found[file] = count;
  }
  expect(found).toEqual({
    // `addReactionCmd`.
    "components/chat/chat-controller.ts": 1,
    // `addDmReaction` and `removeDmReaction`, each on both routes.
    "lib/dm-api.ts": 4,
  });
});
