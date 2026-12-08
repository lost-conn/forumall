/**
 * `provider.icon` in the discovery document (spec §3.1): the admin's branding
 * icon (`PUT /api/provider` `iconUrl`, a Forumall extension), published as an
 * absolute `https` URL when it is one, and left out otherwise.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentSchema, ProviderDiscoverySchema } from "@forumall/shared";

import { pngHeader } from "./helpers/media-samples.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import { makeOfscpCompiler } from "./helpers/ofscp-schemas.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  boot,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

let tmp: string;
let b: Booted;
let alice: Signer;
const compile = makeOfscpCompiler();

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-provider-icon-"));
  b = boot(tmp, "a", { MEDIA_DIR: join(tmp, "media"), ADMIN_HANDLES: "alice" });
  alice = await registerUserWithKey(b, "alice");
});
afterAll(() => {
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** Set the branding icon, then read discovery, checked against the OFSCP schema. */
async function iconFor(iconUrl: string | null): Promise<string | undefined> {
  const put = await signedReq(b, alice, "PUT", "/api/provider", { iconUrl });
  expect(put.status).toBe(200);
  const res = await b.app.request("/.well-known/ofscp-provider");
  expect(res.status).toBe(200);
  const body = await res.json();
  const validate = await compile("provider-discovery.json");
  expect({ valid: validate(body), errors: validate.errors }).toEqual({
    valid: true,
    errors: null,
  });
  return ProviderDiscoverySchema.parse(body).provider.icon;
}

describe("provider.icon in discovery (§3.1)", () => {
  test("absent when no icon is configured", async () => {
    expect(await iconFor(null)).toBeUndefined();
  });

  test("an uploaded icon is its stable https url", async () => {
    const res = await uploadMedia(b.app, alice, pngHeader(8, 8), "icon.png", "image/png");
    expect(res.status).toBe(201);
    const att = AttachmentSchema.parse(await res.json());
    expect(att.url.startsWith("https://")).toBe(true);
    expect(await iconFor(att.url)).toBe(att.url);
  });

  test("an absolute https icon is published as configured", async () => {
    const url = "https://cdn.example/brand/icon.png";
    expect(await iconFor(url)).toBe(url);
  });

  test("a path is resolved against the provider's https origin", async () => {
    expect(await iconFor("/brand/icon.png")).toBe(`https://${DOMAIN}/brand/icon.png`);
  });

  test("an http icon is left out, and discovery stays valid", async () => {
    expect(await iconFor("http://cdn.example/brand/icon.png")).toBeUndefined();
  });
});
