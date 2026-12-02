/**
 * `useComposerUpload`'s `attachmentsForSend` (§5.8): each pending upload is
 * usable in a message held by the composer's target *at send time*; one made
 * for another provider is uploaded again for it, one made for it is reused.
 *
 * The channel composer passes a target that never changes (its place's host,
 * fixed for the composer's life) and a slot of its own, so there every pending
 * upload already matches and nothing is uploaded again. These tests pin the
 * hook's contract for a target that does change, which is what its signature
 * offers to any composer.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createSignal } from "solid-js";
import { useComposerUpload } from "../src/components/shared/composer.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

/** The `target` part of each `POST /api/media` made, in order. */
let targets: string[];
let tab: ReturnType<typeof stubTabStorage>;

beforeEach(() => {
  targets = [];
  tab = stubTabStorage();
  const client = new OfscpClient({
    baseUrl: "https://h.test",
    fetch: (async (_url: string, init: RequestInit) => {
      const body = new TextDecoder().decode(init.body as Uint8Array);
      const to = /name="target"\r\n\r\n([^\r]*)\r\n/.exec(body)?.[1] ?? "";
      targets.push(to);
      const answer = { id: `at-${targets.length}`, url: "u", mime: "text/plain", target: to };
      return Response.json(answer, { status: 201 });
    }) as unknown as typeof fetch,
  });
  setSessionAuth({
    client,
    stored: { actor: "alice@h.test", host: "h.test", keyId: "k", handle: "me", deviceName: "t" },
  });
});

afterEach(() => {
  clearSession();
  tab.restore();
});

const pick = () => new File(["x"], "x.txt", { type: "text/plain" });
const ids = (attachments: readonly { id: string }[]) => attachments.map((a) => a.id);

test("uploads made for the send's target are reused as they are", async () => {
  const upload = useComposerUpload(() => "b.test");
  await upload.onPickFile(pick());
  expect(await upload.attachmentsForSend().then(ids)).toEqual(["at-1"]);
  expect(targets).toEqual(["b.test"]);
});

test("an upload made for another provider is uploaded again for the target", async () => {
  const [target, setTarget] = createSignal("b.test");
  const upload = useComposerUpload(target);
  await upload.onPickFile(pick());
  setTarget("c.test");
  await upload.onPickFile(pick());
  const sent = await upload.attachmentsForSend();
  // The first is uploaded again for c.test; the second, already c.test's, is kept.
  expect(targets).toEqual(["b.test", "c.test", "c.test"]);
  expect(ids(sent)).toEqual(["at-3", "at-2"]);
  expect(sent.map((a) => a.target)).toEqual(["c.test", "c.test"]);
  // The pending list now holds the re-upload, so a second send reuses it.
  expect(await upload.attachmentsForSend().then(ids)).toEqual(["at-3", "at-2"]);
  expect(targets).toHaveLength(3);
  expect(upload.uploading()).toBe(false);
});

test("without a target nothing is sent", async () => {
  const [target, setTarget] = createSignal<string | null>("b.test");
  const upload = useComposerUpload(target);
  await upload.onPickFile(pick());
  setTarget(null);
  await expect(upload.attachmentsForSend()).rejects.toThrow("Cannot attach files");
  expect(targets).toEqual(["b.test"]);
});
