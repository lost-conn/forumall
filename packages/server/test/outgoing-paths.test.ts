/**
 * The path of an outgoing provider-signed request (§4.4.2): the path signed is
 * the path the peer receives, or nothing is sent.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnsafePathError } from "@forumall/shared";

import { assertValidReactionKey } from "../src/http/dm-request.ts";
import { signedProviderFetch } from "../src/provider/federation/http.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
let fed: Federation;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-outgoing-paths-"));
  fed = startFederation(tmp);
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const noFetch = () => Promise.reject(new Error("sent"));

test.each(["", ".", "..", "x".repeat(65)])("%j is not a reaction key (400)", (key) => {
  expect(() => assertValidReactionKey(key)).toThrow(expect.objectContaining({ status: 400 }));
});

describe("a path URL parsing would change", () => {
  test.each([
    "/api/a/../b",
    "/api/a/%2e%2E/b",
    "/api/a/.",
    "/api/a\\..\\b",
    "/api/a b",
    "\\a",
    "//api/a",
    "/.//api/a",
  ])("signedProviderFetch refuses the path %j", async (path) => {
    const init = { method: "POST", url: `https://b.test${path}`, body: "{}" };
    const sent = signedProviderFetch(fed.a.db, fed.a.config, init, noFetch);
    await expect(sent).rejects.toBeInstanceOf(UnsafePathError);
  });
});
