/**
 * Submitting the DM composer (`dm-compose.ts`): one send per submit, and what is
 * written or attached while it is prepared is kept, whatever becomes of it.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Attachment } from "@forumall/shared";
import { type DmSubmission, createDmCompose } from "../src/components/dms/dm-compose.ts";
import { resolveDeliveryClient } from "../src/components/dms/dm-delivery.ts";
import { DmUnconfirmedError } from "../src/components/dms/dm-errors.ts";
import { useComposerUpload } from "../src/components/shared/composer.ts";
import { keyStore } from "../src/lib/key-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { DmMessage } from "../src/stores/dms.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { drain } from "./helpers/dm-held.ts";

const file = (id: string) => ({ id }) as unknown as Attachment;
const reply = (id: string) => ({ id }) as unknown as DmMessage;

let open: { dmId: string; counterparty: string };
let text: string;
let target: DmMessage | null;
let attached: Attachment[];
let error: string | null;
let sends: { message: DmSubmission; attachments: Attachment[] }[];
let lookups: { resolve(): void; reject(e: Error): void }[];
let outcome: () => Promise<unknown>;
let done: number;

const create = () =>
  createDmCompose<string>({
    conversation: () => open,
    text: () => text,
    setText: (t) => {
      text = t;
    },
    replyTarget: () => target,
    clearReply: () => {
      target = null;
    },
    takeAttachments() {
      const taken = attached;
      attached = [];
      return {
        count: taken.length,
        ready: async () => taken,
        putBack: () => {
          attached = [...taken, ...attached];
        },
      };
    },
    setError: (e) => {
      error = e;
    },
    stopTyping() {},
    resolveClient: () =>
      new Promise((resolve, reject) => lookups.push({ resolve: () => resolve("client"), reject })),
    send(message, _client, attachments) {
      sends.push({ message, attachments });
      return outcome();
    },
    onSent: () => {
      done += 1;
    },
  });

let compose: ReturnType<typeof create>;
beforeEach(() => {
  open = { dmId: "dm_b", counterparty: "bob@b.test" };
  text = "first ";
  target = null;
  attached = [];
  error = null;
  sends = [];
  lookups = [];
  done = 0;
  outcome = () => Promise.resolve();
  compose = create();
});
const found = () => {
  lookups.at(-1)?.resolve();
  return drain();
};
const failed = () => {
  lookups.at(-1)?.reject(new Error("no key"));
  return drain();
};
const texts = () => sends.map((s) => s.message.text);

test("a second Enter while the key is looked up sends nothing more", async () => {
  compose.submit();
  compose.submit();
  await found();
  expect(texts()).toEqual(["first"]);
  expect(lookups.length).toBe(1);
  expect([text, done]).toEqual(["", 1]);
});

test("text submitted meanwhile waits in the composer, for its own submit", async () => {
  compose.submit();
  text = "second";
  compose.submit();
  await found();
  expect([texts(), text]).toEqual([["first"], "second"]);
  compose.submit();
  await found();
  expect([texts(), text]).toEqual([["first", "second"], ""]);
});

test("nothing to send: nothing is prepared", () => {
  text = "  ";
  compose.submit();
  open = { dmId: "dm_b", counterparty: "" };
  text = "x";
  compose.submit();
  expect([lookups.length, text]).toEqual([0, "x"]);
});

describe("what is written meanwhile survives", () => {
  test.each<[string, () => Promise<unknown>, string | null]>([
    ["sent", () => Promise.resolve(), null],
    ["refused", () => Promise.reject(new Error("refused")), "refused"],
    ["unconfirmed", () => Promise.reject(new DmUnconfirmedError("x")), "Couldn't confirm"],
  ])("a send that is %s", async (_name, result, notice) => {
    outcome = result;
    compose.submit();
    text = " second draft";
    attached = [file("later")];
    await found();
    expect(text).toBe(" second draft");
    expect(attached).toEqual([file("later")]);
    if (notice === null) expect(error).toBeNull();
    else expect(error).toContain(notice);
  });

  test("a lookup that fails: the message goes back in front of it, unsent", async () => {
    attached = [file("one")];
    compose.submit();
    text = "second";
    attached = [file("two")];
    await failed();
    expect(text).toBe("first \nsecond");
    expect(attached).toEqual([file("one"), file("two")]);
    expect([error, sends.length]).toEqual(["no key", 0]);
    compose.submit();
    await found();
    expect(sends[0]?.attachments).toEqual([file("one"), file("two")]);
  });

  test.each([
    ["first", "", "first"],
    ["", "later", "later"],
  ])("a failed %p with %p written since is %p", async (first, later, result) => {
    text = first;
    attached = [file("one")];
    compose.submit();
    text = later;
    await failed();
    expect(text).toBe(result);
  });
});

test("an attachment alone is sent, and only once", async () => {
  text = "";
  attached = [file("one")];
  compose.submit();
  compose.submit();
  await found();
  expect(sends.map((s) => s.attachments)).toEqual([[file("one")]]);
});

test("the reply context is the submit's; one picked meanwhile is kept", async () => {
  target = reply("m1");
  compose.submit();
  await found();
  expect(sends[0]?.message.replyTo).toEqual(reply("m1"));
  expect(target).toBeNull();
  text = "again";
  target = reply("m1");
  compose.submit();
  target = reply("m2");
  await found();
  expect(target).toEqual(reply("m2"));
});

describe("another conversation is opened meanwhile", () => {
  const carol = { dmId: "dm_c", counterparty: "carol@c.test" };

  test("the message goes to the one it was written in; the other is left alone", async () => {
    target = reply("m1");
    compose.submit();
    open = carol;
    compose.reopen("dm_c");
    text = "to carol";
    target = reply("m1");
    await found();
    expect(sends[0]?.message).toMatchObject({ dmId: "dm_b", counterparty: "bob@b.test" });
    expect([text, target]).toEqual(["to carol", reply("m1")]);
    expect(error).toBeNull();
  });

  test("it can be sent from at once", async () => {
    compose.submit();
    open = carol;
    text = "to carol";
    compose.submit();
    for (const l of lookups) l.resolve();
    await drain();
    expect(sends.map((s) => [s.message.dmId, s.message.text])).toEqual([
      ["dm_b", "first"],
      ["dm_c", "to carol"],
    ]);
  });

  test("a failed lookup's message is held until its conversation is open again", async () => {
    attached = [file("one")];
    compose.submit();
    open = carol;
    text = "to carol";
    await failed();
    compose.reopen("dm_c");
    expect([text, error, attached]).toEqual(["to carol", null, []]);
    text = "";
    open = { dmId: "dm_b", counterparty: "bob@b.test" };
    compose.reopen("dm_b");
    expect([text, error, attached]).toEqual(["first ", "no key", [file("one")]]);
    text = "";
    compose.reopen("dm_b");
    expect(text).toBe("");
  });

  test("a refused send is not reported there", async () => {
    outcome = () => Promise.reject(new Error("refused"));
    compose.submit();
    open = carol;
    await found();
    expect(error).toBeNull();
  });
});

describe("the composer's attachments", () => {
  let uploads: { target: string; finish(): void }[];
  const signIn = () => {
    const client = new OfscpClient({
      baseUrl: "https://h.test",
      fetch: ((_url: string, init: RequestInit) =>
        new Promise((resolve) => {
          const body = new TextDecoder().decode(init.body as Uint8Array);
          const to = /[bc]\.test/.exec(body)?.[0] ?? "";
          const answer = { id: `at-${uploads.length}`, url: "u", mime: "text/plain", target: to };
          uploads.push({
            target: to,
            finish: () => resolve(Response.json(answer, { status: 201 })),
          });
        })) as unknown as typeof fetch,
    });
    setSessionAuth({
      client,
      stored: { actor: "me@h.test", host: "h.test", keyId: "k", handle: "me", deviceName: "t" },
    });
  };
  const pick = (u: ReturnType<typeof useComposerUpload>) =>
    u.onPickFile(new File(["x"], "x.txt", { type: "text/plain" }));
  beforeEach(() => {
    uploads = [];
    signIn();
  });

  test("a file uploaded while a message is made ready belongs to the next one", async () => {
    let to = "b.test";
    const upload = useComposerUpload(() => to);
    const first = pick(upload);
    await drain();
    uploads[0]?.finish();
    await first;
    to = "c.test";
    const taken = upload.takeAttachments();
    to = "b.test";
    const ready = taken.ready();
    const second = pick(upload);
    await drain();
    // Retargeted to the provider that was current at the submit.
    expect(uploads.map((u) => u.target)).toEqual(["b.test", "c.test", "b.test"]);
    uploads[2]?.finish();
    await second;
    expect(upload.uploading()).toBe(true);
    uploads[1]?.finish();
    expect((await ready).length).toBe(1);
    expect(upload.uploading()).toBe(false);
    const { count, putBack } = upload.takeAttachments();
    expect(count).toBe(1);
    putBack();
    taken.putBack();
    expect(upload.takeAttachments().count).toBe(2);
  });
});

test("reading the signing key is bounded", async () => {
  const { getKey } = keyStore;
  setSessionAuth({
    client: new OfscpClient({ baseUrl: "https://h.test" }),
    stored: { actor: "me@h.test", host: "h.test", keyId: "k", handle: "me", deviceName: "t" },
  });
  keyStore.getKey = () => new Promise(() => {});
  try {
    const result = resolveDeliveryClient("bob@b.test", 20).catch((e: unknown) => e);
    const late = new Promise((r) => setTimeout(() => r("still waiting"), 1000));
    expect(await Promise.race([result, late])).toMatchObject({
      message: expect.stringContaining("in time"),
    });
  } finally {
    keyStore.getKey = getKey;
    clearSession();
  }
});
