/**
 * Message body rendering per §5.3 / §5.8, in the real browser: dispatch on
 * `content.mime`, the `text/html` allow-list sanitizer, the link allow-list,
 * `attachment:` references, unreferenced attachments after the body, the
 * article title and cover rules, and untrusted attachments.
 *
 * The composer only produces `text/markdown` messages without article fields,
 * so the cases are placed straight into the render store through the
 * test-only hook (`__forumall_injectMessage`, see packages/web/src/main.tsx).
 */
import type { Page } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { expect, test } from "../harness/fixtures.ts";

/** A 1x1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * One user, owning a public group with an open `general` channel. The injected
 * messages' attachments are at `/test-media/…`, served here as an image, so
 * an image these tests let load is shown as one: which files load, and when,
 * is their subject. A file that fails to load is re-read for a fresh `url`
 * and then shown as a link (§5.8), `attachment-refresh.spec.ts`'s subject.
 */
async function userInChannel(page: Page, baseUrl: string): Promise<string> {
  await page.route(/\/test-media\//, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PNG }),
  );
  await registerUser(page, baseUrl, uniqueHandle());
  await page.goto("/groups");
  await page.getByTestId("open-create-group").click();
  await page.getByTestId("group-name").fill(`Render ${Date.now().toString(36)}`);
  await page.getByTestId("group-tier").selectOption("public");
  await page.getByTestId("create-group-submit").click();
  await page.waitForURL(/\/groups\/[^/]+$/, { timeout: 15_000 });
  await page.getByTestId("open-create-channel").click();
  await page.getByTestId("channel-name").fill("general");
  await page.getByTestId("channel-tier").selectOption("public");
  await page.getByTestId("create-channel-submit").click();
  const row = page.locator('[data-testid="channel-row"][data-channel-name="general"]');
  await row.getByTestId("open-channel").click();
  const chat = page.getByTestId("chat-view");
  await chat.waitFor({ state: "visible", timeout: 10_000 });
  const channelId = await chat.getAttribute("data-channel-id");
  if (!channelId) throw new Error("chat view missing data-channel-id");
  return channelId;
}

/** Place messages in the channel's timeline through the test-only hook. */
async function inject(page: Page, channelId: string, messages: unknown[]): Promise<void> {
  await page.evaluate(
    ([cid, list]) => {
      const hook = (
        globalThis as unknown as {
          __forumall_injectMessage: (channelId: string, message: unknown) => void;
        }
      ).__forumall_injectMessage;
      for (const m of list as unknown[]) hook(cid as string, m);
    },
    [channelId, messages] as const,
  );
}

const row = (page: Page, id: string) =>
  page.locator(`[data-testid="message-row"][data-message-id="${id}"]`);

/**
 * An author homed on the test provider, which holds the channel: its
 * attachments load by themselves (§5.3). The harness pins `DOMAIN` to the
 * server's `localhost:<port>`.
 */
const localAuthor = (baseUrl: string): string => `system@${new URL(baseUrl).host}`;

const base = (id: string, seq: number, author: string) => ({
  id,
  author,
  createdAt: new Date().toISOString(),
  cursor: `zzzzzzzz_${seq}`,
  metadata: [],
});

test("bodies render by content.mime; text/html only through the allow-list", async ({
  page,
  appServer,
}) => {
  const channelId = await userInChannel(page, appServer.baseUrl);
  const local = localAuthor(appServer.baseUrl);
  await inject(page, channelId, [
    {
      ...base("plain_1", 1, local),
      type: "message",
      content: { mime: "text/plain", text: "**not bold** <b>tag</b> [x](https://example.com)" },
      attachments: [],
    },
    {
      ...base("html_1", 2, local),
      type: "message",
      content: {
        mime: "text/html",
        text:
          '<p class="c" onclick="window.__pwned=1">ok <b>bold</b></p>' +
          "<script>window.__pwned=1</script><style>body{display:none}</style>" +
          '<img src="https://tracker.invalid/p.gif" alt="pixel">' +
          '<a href="javascript:window.__pwned=1">bad</a> <a href="/rel">rel</a> ' +
          '<a href="https://example.com/ok">good</a> <iframe src="https://example.com"></iframe>',
      },
      attachments: [],
    },
    {
      ...base("unknown_1", 3, local),
      type: "message",
      content: { mime: "application/x-future", text: "<b>raw</b>" },
      attachments: [],
    },
  ]);

  // text/plain: shown as is.
  const plain = row(page, "plain_1").getByTestId("message-text");
  await expect(plain).toHaveText("**not bold** <b>tag</b> [x](https://example.com)");
  await expect(plain.locator("strong, b, a")).toHaveCount(0);

  // text/html: allowed elements kept, everything else gone, links allow-listed.
  const html = row(page, "html_1").getByTestId("message-text");
  await expect(html.locator("b")).toHaveText("bold");
  await expect(html.locator("p")).not.toHaveAttribute("class", /./);
  await expect(html.locator("script, style, iframe, img")).toHaveCount(0);
  await expect(html).toContainText("pixel");
  await expect(html.locator("a")).toHaveCount(1);
  await expect(html.locator("a")).toHaveAttribute("href", "https://example.com/ok");
  await html.locator("p").click();
  expect(await page.evaluate(() => (globalThis as { __pwned?: number }).__pwned)).toBeUndefined();

  // An unsupported mime is shown as text.
  await expect(row(page, "unknown_1").getByTestId("message-text")).toHaveText("<b>raw</b>");
});

test("attachment: references resolve to the message's own attachments; the rest follow the body", async ({
  page,
  appServer,
}) => {
  const channelId = await userInChannel(page, appServer.baseUrl);
  const local = localAuthor(appServer.baseUrl);
  const url = (name: string) => `${appServer.baseUrl}/test-media/${name}`;
  await inject(page, channelId, [
    {
      ...base("refs_1", 1, local),
      type: "message",
      content: {
        mime: "text/markdown",
        text:
          "![inline cap](attachment:a1) [the doc](attachment:a2) " +
          "![gone](attachment:zz) [gone link](attachment:zz) ![remote](https://example.com/r.png)",
      },
      attachments: [
        { id: "a1", mime: "image/png", url: url("a1.png"), size: 1, filename: "a1.png" },
        { id: "a2", mime: "text/html", url: url("a2.html"), size: 1, filename: "a2.html" },
        { id: "a3", mime: "image/svg+xml", url: url("a3.svg"), size: 1, filename: "a3.svg" },
        {
          id: "a4",
          mime: "text/html",
          url: "data:text/html,<script>window.__pwned=1</script>",
          size: 1,
          filename: "a4.html",
        },
      ],
    },
  ]);
  const message = row(page, "refs_1");
  const text = message.getByTestId("message-text");

  // The referenced image is shown where the body places it.
  await expect(text.getByTestId("body-attachment").getByTestId("attachment-image")).toHaveAttribute(
    "src",
    url("a1.png"),
  );
  // A link reference links the attachment's own URL, as a plain top-level link.
  await expect(text.getByTestId("body-attachment-link")).toHaveAttribute("href", url("a2.html"));
  // An id the message lacks is its caption / link text only; nothing fetched.
  await expect(text).toContainText("gone");
  await expect(text).toContainText("gone link");
  // A body-named remote image is a link, never loaded.
  await expect(text.getByTestId("body-remote-image")).toHaveAttribute(
    "href",
    "https://example.com/r.png",
  );
  await expect(page.locator('img[src="https://example.com/r.png"]')).toHaveCount(0);

  // Only the unreferenced attachments follow the body, in attachments order.
  const trailing = message.getByTestId("attachments");
  await expect(trailing.getByTestId("attachment-image")).toHaveCount(1);
  await expect(trailing.getByTestId("attachment-image")).toHaveAttribute("src", url("a3.svg"));
  // An untrusted data: URL is never used: a label, no link, no load.
  await expect(trailing.getByTestId("attachment-unavailable")).toHaveText(/a4\.html/);
  await expect(trailing.locator("a, img")).toHaveCount(1);

  // §5.8: no file is ever shown from the client's own origin or framed.
  await expect(
    page.locator(
      'iframe, object, embed, [srcdoc], [src^="blob:"], [src^="data:"], [href^="blob:"], [href^="data:"]',
    ),
  ).toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as { __pwned?: number }).__pwned)).toBeUndefined();
});

test("attachment: a remote member's attachments in a local channel load only on a click (§5.3)", async ({
  page,
  appServer,
}) => {
  const channelId = await userInChannel(page, appServer.baseUrl);
  const url = (name: string) => `${appServer.baseUrl}/test-media/${name}`;
  const requested: string[] = [];
  page.on("request", (r) => requested.push(r.url()));
  await inject(page, channelId, [
    {
      ...base("remote_1", 1, "ann@remote.example"),
      type: "message",
      content: { mime: "text/markdown", text: "embedded ![cap](attachment:b1)" },
      attachments: [
        { id: "b1", mime: "image/png", url: url("b1.png"), size: 2048, filename: "b1.png" },
        { id: "b2", mime: "video/mp4", url: url("b2.mp4"), size: 1, filename: "b2.mp4" },
      ],
    },
  ]);
  const message = row(page, "remote_1");
  const embedded = message.getByTestId("message-text").getByTestId("attachment-placeholder");
  const trailing = message.getByTestId("attachments").getByTestId("attachment-placeholder");
  await expect(embedded).toContainText("b1.png");
  await expect(embedded).toContainText("image/png · 2.0 KB");
  await expect(trailing).toContainText("b2.mp4");
  await expect(message.locator("img, video, audio")).toHaveCount(0);
  expect(requested).not.toContain(url("b1.png"));
  expect(requested).not.toContain(url("b2.mp4"));

  // The reader's click loads that attachment, and only that one.
  await embedded.getByTestId("attachment-load").click();
  await expect(message.getByTestId("message-text").getByTestId("attachment-image")).toHaveAttribute(
    "src",
    url("b1.png"),
  );
  await expect.poll(() => requested.includes(url("b1.png"))).toBe(true);
  await expect(trailing).toHaveCount(1);
  await expect(message.locator("video")).toHaveCount(0);
  expect(requested).not.toContain(url("b2.mp4"));
});

test("attachment: a remote author's consent is per URL, not per id (§5.3)", async ({
  page,
  appServer,
}) => {
  const channelId = await userInChannel(page, appServer.baseUrl);
  const url = (name: string) => `${appServer.baseUrl}/test-media/${name}`;
  const requested: string[] = [];
  page.on("request", (r) => requested.push(r.url()));
  const author = "ann@remote.example";
  const png = (id: string, name: string) => ({
    id,
    mime: "image/png",
    url: url(name),
    size: 1,
    filename: name,
  });
  const message = (attachments: unknown[], editedAt?: string) => ({
    ...base("dup_1", 1, author),
    ...(editedAt === undefined ? {} : { editedAt }),
    type: "message",
    content: { mime: "text/plain", text: "two files, one id" },
    attachments,
  });
  await inject(page, channelId, [message([png("x", "a.png"), png("x", "tracker.png")])]);
  const placeholders = row(page, "dup_1").getByTestId("attachment-placeholder");
  await expect(placeholders).toHaveCount(2);

  // Loading the first loads that URL only, though the second has its id.
  await placeholders.nth(0).getByTestId("attachment-load").click();
  await expect(row(page, "dup_1").getByTestId("attachment-image")).toHaveAttribute(
    "src",
    url("a.png"),
  );
  await expect(placeholders).toHaveCount(1);
  await expect(placeholders).toContainText("tracker.png");
  expect(requested).not.toContain(url("tracker.png"));

  // An edit keeping the loaded id but pointing it at another URL: a new
  // placeholder, nothing fetched.
  const later = new Date(Date.now() + 60_000).toISOString();
  await inject(page, channelId, [message([png("x", "moved.png"), png("x", "tracker.png")], later)]);
  await expect(placeholders).toHaveCount(2);
  await expect(placeholders.nth(0)).toContainText("moved.png");
  await expect(row(page, "dup_1").getByTestId("attachment-image")).toHaveCount(0);
  expect(requested).not.toContain(url("moved.png"));
  expect(requested).not.toContain(url("tracker.png"));
});

test("attachment: a remote author's file loaded in the channel stays loaded in the article", async ({
  page,
  appServer,
}) => {
  const channelId = await userInChannel(page, appServer.baseUrl);
  const url = (name: string) => `${appServer.baseUrl}/test-media/${name}`;
  await inject(page, channelId, [
    {
      ...base("remote_art", 1, "ann@remote.example"),
      type: "article",
      title: "Remote article",
      cover: "c1",
      content: { mime: "text/markdown", text: "body" },
      attachments: [{ id: "c1", mime: "image/png", url: url("c1.png"), size: 1 }],
    },
  ]);
  const cover = row(page, "remote_art").getByTestId("article-cover");
  await cover.getByTestId("attachment-load").click();
  await expect(cover.getByTestId("attachment-image")).toHaveAttribute("src", url("c1.png"));

  // The reading pane shows the same message: no second click.
  await row(page, "remote_art").getByTestId("open-article").click();
  const reading = page.getByTestId("article-reading");
  await expect(
    reading.getByTestId("article-cover").getByTestId("attachment-image"),
  ).toHaveAttribute("src", url("c1.png"));
  await expect(reading.getByTestId("attachment-placeholder")).toHaveCount(0);
});

test("article title and cover: title field, else a leading level-1 heading, else untitled", async ({
  page,
  appServer,
}) => {
  const channelId = await userInChannel(page, appServer.baseUrl);
  const local = localAuthor(appServer.baseUrl);
  const url = (name: string) => `${appServer.baseUrl}/test-media/${name}`;
  const img = (id: string) => ({ id, mime: "image/png", url: url(`${id}.png`), size: 1 });
  await inject(page, channelId, [
    {
      ...base("art_setext", 1, local),
      type: "article",
      cover: "c1",
      content: {
        mime: "text/markdown",
        text: "Setext Title\n============\n\nbody text ![in body](attachment:b1)",
      },
      attachments: [img("c1"), img("b1"), img("t1")],
    },
    {
      ...base("art_field", 2, local),
      type: "article",
      title: "Field Title",
      content: { mime: "text/markdown", text: "# Body Heading\n\nmore" },
      attachments: [],
    },
    {
      ...base("art_untitled", 3, local),
      type: "article",
      content: { mime: "text/markdown", text: "intro paragraph\n\n# Later Heading" },
      attachments: [],
    },
  ]);

  // Stream cards.
  await expect(row(page, "art_setext").getByTestId("open-article")).toHaveText("Setext Title");
  await expect(row(page, "art_setext").getByTestId("article-cover")).toBeVisible();
  await expect(row(page, "art_field").getByTestId("open-article")).toHaveText("Field Title");
  await expect(row(page, "art_untitled").getByTestId("open-article")).toHaveText(
    "Untitled article",
  );

  // Reading pane: cover, title, body without the title heading, inline
  // attachment in the body, the unreferenced one after it (not the cover).
  await row(page, "art_setext").getByTestId("open-article").click();
  const reading = page.getByTestId("article-reading");
  await expect(reading.getByTestId("article-title")).toHaveText("Setext Title");
  await expect(
    reading.getByTestId("article-cover").getByTestId("attachment-image"),
  ).toHaveAttribute("src", url("c1.png"));
  const body = reading.getByTestId("article-body");
  await expect(body.locator("h1")).toHaveCount(0);
  await expect(body.getByTestId("attachment-image")).toHaveAttribute("src", url("b1.png"));
  const after = reading.getByTestId("article-attachments").getByTestId("attachment-image");
  await expect(after).toHaveCount(1);
  await expect(after).toHaveAttribute("src", url("t1.png"));
  await reading.getByTestId("article-back").click();

  // With a title field, the body's own heading stays in the body.
  await row(page, "art_field").getByTestId("open-article").click();
  await expect(reading.getByTestId("article-title")).toHaveText("Field Title");
  await expect(reading.getByTestId("article-body").locator("h1")).toHaveText("Body Heading");
  await reading.getByTestId("article-back").click();

  // A level-1 heading that is not the first block is not a title.
  await row(page, "art_untitled").getByTestId("open-article").click();
  await expect(reading.getByTestId("article-title")).toHaveText("Untitled article");
  await expect(reading.getByTestId("article-body").locator("h1")).toHaveText("Later Heading");
});
