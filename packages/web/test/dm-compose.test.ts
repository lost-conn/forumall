/**
 * Submitting the DM composer (`dm-compose.ts`): one send per submit, and what is
 * written or attached while it is prepared is kept, whatever becomes of it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Attachment } from "@forumall/shared";
import { DM_STILL_PREPARING_NOTICE, createDmCompose } from "../src/components/dms/dm-compose.ts";
import type { DmSubmission } from "../src/components/dms/dm-compose.ts";
import { sendComposedDm } from "../src/components/dms/dm-composer-send.ts";
import { resolveDeliveryClient } from "../src/components/dms/dm-delivery.ts";
import { DmUnconfirmedError } from "../src/components/dms/dm-errors.ts";
import {
  DM_INTERRUPTED_NOTICE,
  type DmOutbox,
  createDmOutbox,
} from "../src/components/dms/dm-outbox.ts";
import { type UploadSlot, useComposerUpload } from "../src/components/shared/composer.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { keyStore } from "../src/lib/key-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { PendingUpload } from "../src/lib/pending-uploads.ts";
import { clearDms } from "../src/stores/dms.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import { holdSignIn } from "../src/stores/sign-in-hold.ts";
import { memBackend } from "./helpers/dm-fixtures.ts";
import { drain, heldClient, until } from "./helpers/dm-held.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

const ALICE = "alice@h.test";
const ACCOUNT = { actor: ALICE, host: "h.test", keyId: "k" };
const file = (id: string, target = "b.test"): PendingUpload => ({
  file: new File(["x"], id),
  attachment: { id } as unknown as Attachment,
  target,
});
const ids = (files: readonly PendingUpload[]) =>
  files.map((f) => (f.attachment as unknown as { id: string }).id);
/** A reply to bob's message `id`, which alice's provider holds (§7.4). */
const reply = (id: string) => ({ holder: "h.test", id, author: "bob@b.test" });

const signIn = (actor = ALICE, client = new OfscpClient({ baseUrl: "https://h.test" })) =>
  setSessionAuth({
    client,
    stored: { actor, host: "h.test", keyId: "k", handle: "me", deviceName: "t" },
  });

const BOB = { account: ACCOUNT, dmId: "dm_b", counterparty: "bob@b.test", target: "b.test" };
const CAROL = { account: ACCOUNT, dmId: "dm_c", counterparty: "carol@c.test", target: "c.test" };

let outbox: DmOutbox;
/** The open thread; `undefined` once it is closed, when reading it throws as a disposed prop does. */
let open: typeof BOB | undefined;
let sends: { message: DmSubmission; attachments: Attachment[] }[];
let lookups: { resolve(): void; reject(e: Error): void }[];
let outcome: () => Promise<unknown>;
let reupload: (target: string) => Promise<Attachment>;
let done: number;

const shown = () => {
  if (!open) throw new Error("Stale read from <Show>.");
  return open;
};
const draft = (of = BOB) => outbox.draft(of);
const write = (text: string, of = BOB) => outbox.update(of, { text });
const create = () =>
  createDmCompose<string>({
    outbox,
    conversation: shown,
    uploader: () => {
      shown();
      return (_file, target) => reupload(target);
    },
    stopTyping: () => {
      shown();
    },
    resolveClient: () =>
      new Promise((resolve, reject) => lookups.push({ resolve: () => resolve("client"), reject })),
    send(message, _client, attachments) {
      sends.push({ message, attachments });
      return outcome();
    },
    onSent: () => {
      done += 1;
    },
    reuploadTimeoutMs: 20,
  });

let compose: ReturnType<typeof create>;
let tab: ReturnType<typeof stubTabStorage>;
beforeEach(() => {
  tab = stubTabStorage();
  signIn();
  outbox = createDmOutbox();
  open = BOB;
  write("first ");
  sends = [];
  lookups = [];
  done = 0;
  outcome = () => Promise.resolve();
  reupload = async (target) => file("again", target).attachment;
  compose = create();
});
afterEach(() => {
  tab.restore();
  clearSession();
});
/** The page is loaded again: only the tab's storage is left of it. */
const reload = () => {
  outbox = createDmOutbox();
  compose = create();
};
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
  expect([draft().text, draft().error, done]).toEqual(["", null, 1]);
});

test("text submitted meanwhile waits in the composer, told why, for its own submit", async () => {
  compose.submit();
  write("second");
  compose.submit();
  expect(draft()).toMatchObject({ text: "second", error: DM_STILL_PREPARING_NOTICE });
  await found();
  expect([texts(), draft().text, draft().error]).toEqual([["first"], "second", null]);
  compose.submit();
  await found();
  expect([texts(), draft().text]).toEqual([["first", "second"], ""]);
});

test("nothing to send: nothing is prepared", () => {
  write("  ");
  compose.submit();
  open = { ...BOB, counterparty: "" };
  write("x");
  compose.submit();
  expect([lookups.length, draft().text]).toEqual([0, "x"]);
});

test("a submit clears the error, and an error is the conversation's own", async () => {
  outbox.update(BOB, { error: "old" });
  compose.submit();
  expect(draft().error).toBeNull();
});

describe("what is written meanwhile survives", () => {
  test.each<[string, () => Promise<unknown>, string | null]>([
    ["sent", () => Promise.resolve(), null],
    ["refused", () => Promise.reject(new Error("refused")), "refused"],
    ["unconfirmed", () => Promise.reject(new DmUnconfirmedError("x")), "Couldn't confirm"],
  ])("a send that is %s", async (_name, result, notice) => {
    outcome = result;
    compose.submit();
    outbox.update(BOB, { text: " second draft", uploads: [file("later")] });
    await found();
    expect(draft().text).toBe(" second draft");
    expect(ids(draft().uploads)).toEqual(["later"]);
    if (notice === null) expect(draft().error).toBeNull();
    else expect(draft().error).toContain(notice);
  });

  test("a lookup that fails: the message goes back alone, what came since after it", async () => {
    outbox.update(BOB, { uploads: [file("one")] });
    compose.submit();
    outbox.update(BOB, { text: "second", uploads: [file("two")] });
    await failed();
    expect(draft()).toMatchObject({ text: "first ", error: "no key" });
    expect(ids(draft().uploads)).toEqual(["one"]);
    expect(outbox.later(BOB)).toMatchObject({ text: "second", replyTo: null });
    expect(ids(outbox.later(BOB)?.uploads ?? [])).toEqual(["two"]);
    expect(sends.length).toBe(0);
    compose.submit();
    await found();
    expect(draft()).toMatchObject({ text: "second", error: null });
    expect(outbox.later(BOB)).toBeNull();
    compose.submit();
    await found();
    expect(sends.map((s) => [s.message.text, s.attachments])).toEqual([
      ["first", [file("one").attachment]],
      ["second", [file("two").attachment]],
    ]);
  });

  test.each([
    ["first", "", "first", null],
    ["", "later", "", "later"],
    ["first", "  ", "first", null],
  ])("a failed %p with %p written since: %p, then %p", async (first, since, now, after) => {
    outbox.update(BOB, { text: first, uploads: [file("one")] });
    compose.submit();
    write(since);
    await failed();
    expect(draft().text).toBe(now);
    expect(outbox.later(BOB)?.text ?? null).toBe(after);
  });

  test("dropping the message given back: what came since is the draft", async () => {
    compose.submit();
    write("second");
    await failed();
    outbox.drop(BOB);
    expect(draft()).toMatchObject({ text: "second", error: null });
    expect(outbox.later(BOB)).toBeNull();
    reload();
    expect(draft().text).toBe("second");
  });

  test("a send that throws at once: back in the draft", async () => {
    outcome = () => {
      throw new Error("broken");
    };
    compose.submit();
    await found();
    expect(draft()).toMatchObject({ text: "first ", error: "broken" });
    expect(outbox.preparing(BOB)).toBe(false);
  });
});

test("an upload that failed meanwhile is still said to have", async () => {
  compose.submit();
  outbox.update(BOB, { error: "Upload failed." });
  await found();
  expect(draft().error).toBe("Upload failed.");
});

test("an attachment alone is sent, and only once", async () => {
  outbox.update(BOB, { text: "", uploads: [file("one")] });
  compose.submit();
  compose.submit();
  await found();
  expect(sends.map((s) => s.attachments)).toEqual([[file("one").attachment]]);
});

describe("the reply context", () => {
  test("is the submit's; one picked meanwhile is kept", async () => {
    outbox.update(BOB, { replyTo: reply("m1") });
    compose.submit();
    expect(draft().replyTo).toBeNull();
    outbox.update(BOB, { replyTo: reply("m2") });
    await found();
    expect(sends[0]?.message.replyTo).toEqual(reply("m1"));
    expect(draft().replyTo).toEqual(reply("m2"));
  });
  test.each([[null], ["m2"]])(
    "goes back with the text; one picked meanwhile (%p) after it",
    async (later) => {
      outbox.update(BOB, { replyTo: reply("m1") });
      compose.submit();
      if (later) outbox.update(BOB, { replyTo: reply(later) });
      await failed();
      expect(draft().replyTo).toEqual(reply("m1"));
      expect(outbox.later(BOB)?.replyTo ?? null).toEqual(later === null ? null : reply(later));
    },
  );
  test("survives a reload with its holder", () => {
    outbox.update(BOB, { text: "re", replyTo: reply("m1") });
    reload();
    expect(draft().replyTo).toEqual(reply("m1"));
  });
  /** Rewrite every stored reply target as a client from before holders stored it. */
  const storeWithoutHolders = () => {
    for (const key of tab.keys()) {
      const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
      for (const part of ["draft", "taken", "resume", "later"]) {
        const replyTo = value?.[part]?.replyTo;
        if (replyTo) value[part].replyTo = { id: replyTo.id, author: replyTo.author };
      }
      sessionStorage.setItem(key, JSON.stringify(value));
    }
  };
  // A reply's `reference` is (holder, id) (§7.4). A target stored before it
  // named the holder is held where that client's reply would have said: the
  // provider of the parent's recipient.
  test.each([
    ["the counterparty's", "bob@b.test", "h.test"],
    ["my own", ALICE, "b.test"],
  ])("stored without a holder, a reply to %s message is still one", (_whose, author, holder) => {
    outbox.update(BOB, { text: "re", replyTo: { holder, id: "m1", author } });
    storeWithoutHolders();
    reload();
    expect(draft()).toMatchObject({ text: "re", replyTo: { holder, id: "m1", author } });
  });
  test("stored without a holder, a message a reload caught keeps its id", async () => {
    write("re");
    outbox.update(BOB, { replyTo: reply("m1") });
    const taken = outbox.take(BOB);
    storeWithoutHolders();
    reload();
    expect(draft()).toMatchObject({ text: "re", replyTo: reply("m1") });
    expect(outbox.take(BOB).clientMessageId).toBe(taken.clientMessageId);
  });
});

describe("attachments made for another provider", () => {
  test("are uploaded again for the message's; those for it are not", async () => {
    outbox.update(BOB, { uploads: [file("other", "c.test"), file("own")] });
    compose.submit();
    await found();
    expect(sends[0]?.attachments).toEqual([file("again").attachment, file("own").attachment]);
  });

  test("a re-upload that never ends is bounded: nothing sent, all of it back", async () => {
    reupload = () => new Promise(() => {});
    outbox.update(BOB, { uploads: [file("other", "c.test")] });
    compose.submit();
    await found();
    await new Promise((r) => setTimeout(r, 60));
    expect(sends.length).toBe(0);
    expect(draft()).toMatchObject({ text: "first ", error: expect.stringContaining("in time") });
    expect(ids(draft().uploads)).toEqual(["other"]);
    expect(outbox.preparing(BOB)).toBe(false);
  });

  test("what was uploaded again is kept when the lookup fails", async () => {
    outbox.update(BOB, { uploads: [file("other", "c.test")] });
    compose.submit();
    await drain();
    await failed();
    expect(ids(draft().uploads)).toEqual(["again"]);
  });

  test("without its file, after a reload, it must be attached again", async () => {
    outbox.update(BOB, { uploads: [file("other", "c.test")] });
    reload();
    compose.submit();
    await found();
    expect(sends.length).toBe(0);
    expect(draft()).toMatchObject({
      text: "first ",
      error: expect.stringContaining("attached again"),
    });
  });
});

describe("the thread is closed meanwhile", () => {
  beforeEach(() => {
    outbox.update(BOB, { uploads: [file("one")], replyTo: reply("m1") });
    compose.submit();
    open = undefined;
  });
  test("the message is sent", async () => {
    await found();
    expect(sends[0]).toMatchObject({
      message: { ...BOB, text: "first", replyTo: reply("m1") },
      attachments: [{ id: "one" }],
    });
    expect([done, draft().text, outbox.preparing(BOB)]).toEqual([1, "", false]);
  });
  test.each([
    ["refused", () => Promise.reject(new Error("refused")), "refused"],
    ["unconfirmed", () => Promise.reject(new DmUnconfirmedError("x")), "Couldn't confirm"],
  ])("a send %s is said there when it is opened again", async (_name, result, notice) => {
    outcome = result;
    await found();
    expect(draft().error).toContain(notice);
  });
  test("what could not be prepared is there when it is opened again", async () => {
    await failed();
    open = BOB;
    compose = create();
    expect(draft()).toMatchObject({ text: "first ", error: "no key", replyTo: reply("m1") });
    expect(ids(draft().uploads)).toEqual(["one"]);
    compose.submit();
    await found();
    expect(texts()).toEqual(["first"]);
  });
  test("opened again meanwhile, its composer does not send past it", async () => {
    open = BOB;
    compose = create();
    write("second");
    compose.submit();
    expect(draft()).toMatchObject({ text: "second", error: DM_STILL_PREPARING_NOTICE });
    await found();
    expect(texts()).toEqual(["first"]);
  });
});

describe("another conversation is opened meanwhile", () => {
  test("the message goes to the one it was written in; the other is left alone", async () => {
    compose.submit();
    open = CAROL;
    outbox.update(CAROL, { text: "to carol", replyTo: reply("m1") });
    await found();
    expect(sends[0]?.message).toMatchObject({ dmId: "dm_b", counterparty: "bob@b.test" });
    expect(draft(CAROL)).toMatchObject({ text: "to carol", replyTo: reply("m1"), error: null });
  });

  test("it can be sent from at once", async () => {
    compose.submit();
    open = CAROL;
    write("to carol", CAROL);
    compose.submit();
    for (const l of lookups) l.resolve();
    await drain();
    expect(sends.map((s) => [s.message.dmId, s.message.text])).toEqual([
      ["dm_b", "first"],
      ["dm_c", "to carol"],
    ]);
  });

  test("a failed lookup's message goes back into its own draft", async () => {
    compose.submit();
    open = CAROL;
    write("to carol", CAROL);
    await failed();
    expect(draft(CAROL)).toMatchObject({ text: "to carol", error: null, uploads: [] });
    expect(draft()).toMatchObject({ text: "first ", error: "no key" });
  });

  test("a draft stays in the conversation it was written in", () => {
    expect(draft(CAROL).text).toBe("");
    expect(draft({ ...BOB, account: { ...ACCOUNT, actor: "mallory@h.test" } }).text).toBe("");
  });

  test("a refused send is not reported there", async () => {
    outcome = () => Promise.reject(new Error("refused"));
    compose.submit();
    open = CAROL;
    await found();
    expect(draft(CAROL).error).toBeNull();
  });
});

describe("the user logs out meanwhile", () => {
  test.each([
    ["nobody", () => clearSession()],
    ["another account", () => signIn("dave@h.test")],
  ])("%s is signed in: not sent, and the draft is the writer's", async (_name, leave) => {
    outbox.update(BOB, { uploads: [file("one")] });
    compose.submit();
    leave();
    await found();
    expect(sends.length).toBe(0);
    expect(draft()).toMatchObject({ text: "first ", error: expect.stringContaining("signed out") });
    expect(ids(draft().uploads)).toEqual(["one"]);
    expect(draft({ ...BOB, account: { ...ACCOUNT, actor: "dave@h.test" } })).toMatchObject({
      text: "",
      uploads: [],
    });
  });
});

describe("the page is reloaded", () => {
  test("during preparation: it is back in the draft with a reason, what came since after it", async () => {
    outbox.update(BOB, { uploads: [file("one")], replyTo: reply("m1") });
    compose.submit();
    write("second");
    reload();
    expect(draft()).toEqual({
      text: "first ",
      uploads: [{ attachment: file("one").attachment, target: "b.test" }],
      replyTo: reply("m1"),
      error: DM_INTERRUPTED_NOTICE,
    });
    expect(outbox.later(BOB)).toEqual({ text: "second", uploads: [], replyTo: null });
    compose.submit();
    await found();
    expect(sends[0]).toMatchObject({ attachments: [{ id: "one" }] });
    expect(draft()).toMatchObject({ text: "second", error: null });
  });
  test("with nothing written since: the same", () => {
    compose.submit();
    reload();
    expect(draft()).toMatchObject({ text: "first ", error: DM_INTERRUPTED_NOTICE });
  });
  test("after it failed: the draft is still there", async () => {
    compose.submit();
    await failed();
    reload();
    expect(draft()).toMatchObject({ text: "first ", error: "no key" });
  });
  test("after it failed with more written meanwhile: what was set aside is still set aside", async () => {
    compose.submit();
    write("second");
    await failed();
    reload();
    expect(draft()).toMatchObject({ text: "first ", error: "no key" });
    expect(outbox.later(BOB)).toEqual({ text: "second", uploads: [], replyTo: null });
  });
  test("after it was sent: nothing is left of it", async () => {
    compose.submit();
    await found();
    reload();
    expect(draft()).toMatchObject({ text: "", error: null });
    expect(tab.keys()).toEqual([]);
  });
  test.each(["not json", "1", "{}", '{"taken":{},"draft":{"uploads":3}}'])(
    "a stored draft of %p is no draft",
    (stored) => {
      for (const key of tab.keys()) sessionStorage.setItem(key, stored);
      reload();
      expect(draft()).toMatchObject({ text: "", uploads: [], replyTo: null });
    },
  );
  test("a full storage keeps the draft for the page, and no older one after it", () => {
    tab.full = true;
    write("longer");
    expect(createDmOutbox().draft(BOB).text).toBe("longer");
    expect(tab.keys()).toEqual([]);
    tab.full = false;
    write("");
    expect(createDmOutbox().draft(BOB).text).toBe("");
  });
});

describe("a copy of the tab (duplicated, or opened by it) while a message is prepared", () => {
  /** The copy: this tab's storage as it is now, in a page of its own. */
  const copyTab = (): (() => void) => {
    const copy = stubTabStorage(tab.items);
    reload();
    return () => copy.restore();
  };
  const sentIds = () => sends.map((s) => s.message.clientMessageId);

  test("sends it under the original's id: the provider stores it once", async () => {
    compose.submit();
    const back = copyTab();
    try {
      expect(draft()).toMatchObject({ text: "first ", error: DM_INTERRUPTED_NOTICE });
      compose.submit();
      for (const l of lookups) l.resolve();
      await drain();
      expect(texts()).toEqual(["first", "first"]);
      expect(new Set(sentIds()).size).toBe(1);
    } finally {
      back();
    }
  });

  test("with more written before the copy: sent alone under its id, the rest after it", async () => {
    compose.submit();
    write("second");
    const back = copyTab();
    try {
      expect(draft()).toMatchObject({ text: "first ", error: DM_INTERRUPTED_NOTICE });
      expect(outbox.later(BOB)?.text).toBe("second");
      compose.submit();
      for (const l of lookups) l.resolve();
      await drain();
      expect(texts()).toEqual(["first", "first"]);
      expect(new Set(sentIds()).size).toBe(1);
      expect(draft().text).toBe("second");
      compose.submit();
      await found();
      expect(texts()).toEqual(["first", "first", "second"]);
      expect(new Set(sentIds()).size).toBe(2);
    } finally {
      back();
    }
  });

  test("the notice says that a changed message is a new one", () => {
    expect(DM_INTERRUPTED_NOTICE).toContain("If you change it, it is sent as a new message.");
  });

  test("changed first, it is another message, with an id of its own", async () => {
    compose.submit();
    const back = copyTab();
    try {
      write("first, and more");
      compose.submit();
      for (const l of lookups) l.resolve();
      await drain();
      expect(texts()).toEqual(["first", "first, and more"]);
      expect(new Set(sentIds()).size).toBe(2);
    } finally {
      back();
    }
  });
});

describe("a message given back by its preparation", () => {
  test("keeps its id when sent unchanged, which a copy may have sent", () => {
    const taken = outbox.take(BOB);
    outbox.putBack(BOB, "no key", taken.uploads);
    expect(outbox.take(BOB).clientMessageId).toBe(taken.clientMessageId);
  });
  test("keeps it, alone, when more was written while it was out", () => {
    const taken = outbox.take(BOB);
    write("second");
    outbox.putBack(BOB, "no key", taken.uploads);
    expect(draft().text).toBe("first ");
    const again = outbox.take(BOB);
    expect([again.text, again.clientMessageId]).toEqual(["first ", taken.clientMessageId]);
    expect(draft().text).toBe("second");
  });
  test("is another message once more is written", () => {
    const taken = outbox.take(BOB);
    outbox.putBack(BOB, "no key", taken.uploads);
    write("first and more");
    expect(outbox.take(BOB).clientMessageId).not.toBe(taken.clientMessageId);
  });
  test("a reload keeps that id too", () => {
    const taken = outbox.take(BOB);
    outbox.putBack(BOB, "no key", taken.uploads);
    reload();
    expect(outbox.take(BOB).clientMessageId).toBe(taken.clientMessageId);
  });
  test("each new message has an id of its own", () => {
    const one = outbox.take(BOB);
    outbox.release(BOB);
    write("first ");
    expect(outbox.take(BOB).clientMessageId).not.toBe(one.clientMessageId);
  });
  test("with nothing taken (a logout removed it), only why is said", () => {
    outbox.putBack(BOB, "no key", [file("x")]);
    expect(draft()).toEqual({ text: "first ", uploads: [], replyTo: null, error: "no key" });
  });
});

describe("the composer's attachments", () => {
  let uploads: { target: string; finish(): void }[];
  const client = () =>
    new OfscpClient({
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
  const slotOf = (of: typeof BOB): UploadSlot => ({
    uploads: () => draft(of).uploads,
    update: (change) => outbox.update(of, { uploads: change(draft(of).uploads) }),
    error: () => draft(of).error,
    setError: (error) => outbox.update(of, { error }),
  });
  beforeEach(() => {
    uploads = [];
    signIn(ALICE, client());
  });

  test("a file uploaded across a switch is the conversation's it was picked in", async () => {
    const upload = useComposerUpload(
      () => shown().target,
      () => slotOf(shown()),
    );
    const picked = upload.onPickFile(new File(["x"], "x.txt", { type: "text/plain" }));
    await drain();
    open = CAROL;
    expect(upload.uploading()).toBe(true);
    uploads[0]?.finish();
    await picked;
    expect(uploads.map((u) => u.target)).toEqual(["b.test"]);
    expect(upload.uploading()).toBe(false);
    expect(draft(CAROL).uploads).toEqual([]);
    expect(draft().uploads).toMatchObject([{ target: "b.test" }]);
  });
});

test("reading the signing key is bounded", async () => {
  const { getKey } = keyStore;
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

test("the composer sends a message under the id the outbox gave it", async () => {
  clearDms();
  const { client, requests } = heldClient();
  const taken = outbox.take(BOB);
  const sending = sendComposedDm(
    { ...BOB, text: "first", replyTo: null, clientMessageId: taken.clientMessageId },
    { client, sentStore: new DmSentStore(ALICE, memBackend()), deliveryClient: null },
    [],
    holdSignIn(),
  ).catch((e: unknown) => e);
  await until(() => requests.length === 1);
  expect(requests[0]?.body).toMatchObject({ clientMessageId: taken.clientMessageId });
  requests[0]?.answer(400, { errorCode: "bad_request" });
  await sending;
  clearDms();
});
