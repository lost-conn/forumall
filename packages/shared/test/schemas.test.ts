import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import {
  AuthLoginRequestSchema,
  AuthRecoverConfirmRequestSchema,
  AuthRecoverRequestSchema,
  Ed25519PublicKeySchema,
  GroupSchema,
  JoinCreateRequestSchema,
  MemberSchema,
  MessageSchema,
  MessagesPageSchema,
  PrivacySettingsUpdateRequestSchema,
  ProviderDiscoverySchema,
  ReactionSchema,
  TimelineItemSchema,
  UserKeysResponseSchema,
  WsAuthenticateSchema,
  WsEnvelopeSchema,
  isKnownWsType,
} from "../src/schemas/index.ts";
import { UserRefSchema } from "../src/schemas/index.ts";
import { generateKeyPair } from "../src/signing.ts";

import { SAMPLES_DIR, SAMPLE_SCHEMAS } from "./sample-schemas.ts";

function sampleName(file: string): string {
  return basename(file, ".sample.json");
}

const sampleFiles = readdirSync(SAMPLES_DIR)
  .filter((f) => f.endsWith(".sample.json"))
  .sort();

describe("OFSCP sample fixtures parse against their schemas", () => {
  test("every sample file has a mapped schema (completeness guard)", () => {
    const unmapped = sampleFiles.map(sampleName).filter((name) => !(name in SAMPLE_SCHEMAS));
    // If this fails, an ofscp sample exists with no corresponding schema.
    expect(unmapped).toEqual([]);
  });

  test("at least the expected number of samples are present", () => {
    // Sanity: guard against an empty/misconfigured SAMPLES_DIR silently passing.
    expect(sampleFiles.length).toBeGreaterThanOrEqual(75);
  });

  for (const file of sampleFiles) {
    const name = sampleName(file);
    test(`${file} parses`, () => {
      const schema = SAMPLE_SCHEMAS[name];
      if (!schema) {
        throw new Error(`no schema mapped for sample "${name}"`);
      }
      const raw = JSON.parse(readFileSync(join(SAMPLES_DIR, file), "utf8"));
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw new Error(
          `${file} failed to parse:\n${JSON.stringify(result.error.issues, null, 2)}`,
        );
      }
      expect(result.success).toBe(true);
    });
  }
});

/**
 * Reject cases: `<schema-name>.<case>.invalid.json` is a document the named
 * schema MUST reject, pinning a normative rule (ofscp `validate-schemas.mjs`
 * runs the same files against the JSON Schemas). The schema name before the
 * first `.` keys into {@link SAMPLE_SCHEMAS}.
 */
function rejectSchemaName(file: string): string {
  return file.slice(0, file.indexOf("."));
}

const rejectFiles = readdirSync(SAMPLES_DIR)
  .filter((f) => f.endsWith(".invalid.json"))
  .sort();

describe("OFSCP reject cases are rejected by their schemas", () => {
  test("every reject case names a mapped schema (completeness guard)", () => {
    const unmapped = rejectFiles.filter((f) => !(rejectSchemaName(f) in SAMPLE_SCHEMAS));
    // If this fails, an ofscp reject case exists for a schema not mapped above.
    expect(unmapped).toEqual([]);
  });

  test("at least the expected number of reject cases are present", () => {
    expect(rejectFiles.length).toBeGreaterThanOrEqual(2);
  });

  for (const file of rejectFiles) {
    test(`${file} is rejected`, () => {
      const schema = SAMPLE_SCHEMAS[rejectSchemaName(file)];
      if (!schema) {
        throw new Error(`no schema mapped for reject case "${file}"`);
      }
      const raw = JSON.parse(readFileSync(join(SAMPLES_DIR, file), "utf8"));
      expect(schema.safeParse(raw).success).toBe(false);
    });
  }
});

describe("Ed25519PublicKey: raw 32-byte key in padded standard base64 (§4.3.2)", () => {
  const b64 = (n: number, fill = 7) => Buffer.from(new Uint8Array(n).fill(fill)).toString("base64");

  test("a freshly generated public key is accepted", () => {
    expect(Ed25519PublicKeySchema.safeParse(generateKeyPair().publicKey).success).toBe(true);
    expect(Ed25519PublicKeySchema.safeParse(b64(32)).success).toBe(true);
  });

  test("the wrong length, unpadded, or url-safe forms are rejected", () => {
    expect(Ed25519PublicKeySchema.safeParse(b64(16)).success).toBe(false);
    expect(Ed25519PublicKeySchema.safeParse(b64(44)).success).toBe(false);
    expect(Ed25519PublicKeySchema.safeParse(b64(32).replace(/=$/, "")).success).toBe(false);
    expect(Ed25519PublicKeySchema.safeParse(b64(32, 0xff).replace(/\//g, "_")).success).toBe(false);
  });

  test("a non-canonical final character (nonzero pad bits) is rejected", () => {
    // b64(32) ends in "c="; "d" decodes to the same 32 bytes but sets one of
    // the two pad bits, so it is not the canonical encoding.
    const key = b64(32);
    const nonCanonical = `${key.slice(0, 42)}d=`;
    expect(Buffer.from(nonCanonical, "base64").length).toBe(32);
    expect(Ed25519PublicKeySchema.safeParse(nonCanonical).success).toBe(false);
  });
});

describe("UserRef is an actor only, as identity.json#/$defs/UserRef (§2.2)", () => {
  test("handle@domain actors are accepted", () => {
    for (const ok of [
      "jane@a.com",
      "guest_0a1b2c3d@a.test",
      "bob-1@localhost:8443",
      "amy@xn--bcher-kva.example",
    ]) {
      expect(UserRefSchema.safeParse(ok).success).toBe(true);
    }
  });

  test("a user URI, a bare handle or an invalid handle/domain is rejected", () => {
    for (const bad of [
      "https://a.com/api/users/jane",
      "jane",
      "Jane@a.com",
      "jane@A.com",
      "ja@a.com", // handle shorter than 3
      "jane doe@a.com",
      "jane@a.com/x",
      "jane@@a.com",
    ]) {
      expect(UserRefSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("actor fields reject a URI (privacy lists, keys `actor`)", () => {
    const uri = "https://a.com/api/users/jane";
    expect(PrivacySettingsUpdateRequestSchema.safeParse({ denyList: [uri] }).success).toBe(false);
    expect(
      PrivacySettingsUpdateRequestSchema.safeParse({ allowList: ["jane@a.com"] }).success,
    ).toBe(true);
    expect(
      UserKeysResponseSchema.safeParse({
        actor: uri,
        keys: [],
        cache_until: "2026-01-01T00:00:00Z",
      }).success,
    ).toBe(false);
  });
});

describe("forward-compatibility (§2.3): unknown keys are preserved", () => {
  test("an unknown top-level field survives parsing (object schema)", () => {
    const input = {
      user: "jane@a.com",
      role: "admin",
      joinedAt: "2025-03-01T12:00:00Z",
      futureField: { nested: 42 },
    };
    const parsed = MemberSchema.parse(input);
    expect((parsed as Record<string, unknown>).futureField).toEqual({
      nested: 42,
    });
  });

  test("an unknown field inside a nested object survives", () => {
    const input = {
      id: "msg_1",
      author: "jane@a.com",
      type: "message",
      content: { text: "hi", mime: "text/plain", future: true },
      attachments: [],
      createdAt: "2025-03-01T12:00:00Z",
      metadata: [],
    };
    const parsed = MessageSchema.parse(input);
    expect((parsed.content as Record<string, unknown>).future).toBe(true);
  });
});

describe("forward-compatibility (§2.3): unknown WS types do not throw", () => {
  test("an envelope carrying a novel `type` parses successfully", () => {
    const envelope = {
      id: "evt_future",
      type: "some.future.event",
      ts: "2026-01-01T12:00:00Z",
      data: { anything: "goes", n: 1 },
    };
    const result = WsEnvelopeSchema.safeParse(envelope);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe("some.future.event");
      expect((result.data.data as Record<string, unknown>).anything).toBe("goes");
    }
  });

  test("isKnownWsType narrows known vs unknown types without throwing", () => {
    expect(isKnownWsType("message.created")).toBe(true);
    expect(isKnownWsType("authenticate")).toBe(true);
    expect(isKnownWsType("some.future.event")).toBe(false);
  });
});

describe("negative cases: missing required fields are rejected", () => {
  test("a Group with no `name` is rejected", () => {
    const result = GroupSchema.safeParse({
      id: "grp_1",
      owner: "jane@a.com",
      joinPolicy: "open",
      tier: "public",
      permissions: {},
      createdAt: "2025-03-01T12:00:00Z",
      updatedAt: "2025-03-01T12:00:00Z",
      metadata: [],
    });
    expect(result.success).toBe(false);
  });

  test("a Message with no `id` is rejected", () => {
    const result = MessageSchema.safeParse({
      author: "jane@a.com",
      type: "message",
      content: { text: "hi", mime: "text/plain" },
      attachments: [],
      createdAt: "2025-03-01T12:00:00Z",
      metadata: [],
    });
    expect(result.success).toBe(false);
  });

  test("a strict auth-login request rejects unknown keys", () => {
    const result = AuthLoginRequestSchema.safeParse({
      handle: "alice",
      password: "pw",
      extra: "nope",
    });
    expect(result.success).toBe(false);
  });

  test("account-recovery confirm enforces token and newPassword lengths (§4.1.3)", () => {
    const ok = { token: "rt_x", newPassword: "12345678" };
    expect(AuthRecoverConfirmRequestSchema.safeParse(ok).success).toBe(true);
    expect(AuthRecoverConfirmRequestSchema.safeParse({ ...ok, token: "" }).success).toBe(false);
    expect(
      AuthRecoverConfirmRequestSchema.safeParse({ ...ok, newPassword: "1234567" }).success,
    ).toBe(false);
  });

  test("discovery `recovery_endpoint` must be an https URI (§3.1, §4.1.3)", () => {
    const sample = JSON.parse(
      readFileSync(join(SAMPLES_DIR, "provider-discovery.sample.json"), "utf8"),
    );
    const withEndpoint = (recovery_endpoint: string) => ({
      ...sample,
      provider: {
        ...sample.provider,
        authentication: { ...sample.provider.authentication, recovery_endpoint },
      },
    });
    expect(
      ProviderDiscoverySchema.safeParse(withEndpoint("https://social.example/api/auth/recover"))
        .success,
    ).toBe(true);
    expect(
      ProviderDiscoverySchema.safeParse(withEndpoint("http://social.example/api/auth/recover"))
        .success,
    ).toBe(false);
  });

  test("account-recovery requests pass unknown keys through (§4.1.3)", () => {
    const recover = AuthRecoverRequestSchema.safeParse({ handle: "alice", extra: 1 });
    expect(recover.success && recover.data).toEqual({ handle: "alice", extra: 1 });
    const confirm = AuthRecoverConfirmRequestSchema.safeParse({
      token: "rt_x",
      newPassword: "correct horse",
      extra: 1,
    });
    expect(confirm.success && confirm.data).toEqual({
      token: "rt_x",
      newPassword: "correct horse",
      extra: 1,
    });
  });

  test("a WS authenticate frame with a wrong `type` is rejected", () => {
    const result = WsAuthenticateSchema.safeParse({
      id: "cli_1",
      type: "not-authenticate",
      ts: "2026-01-01T12:00:00Z",
      data: {
        actor: "alice@a.com",
        keyId: "k1",
        timestamp: "2026-01-01T12:00:00Z",
        signature: "sig",
      },
    });
    expect(result.success).toBe(false);
  });
});

describe("history and reply pages hold messages only (§7.2, lost-conn/ofscp#37)", () => {
  // `messages-page` is the shape of both channel history and a reply listing
  // (`GET …/messages` and `GET …/messages/{messageId}/replies`); there is no
  // separate replies-page schema. Its `items` are `TimelineItem` = `Message`.
  const message = {
    id: "msg_1",
    author: "jane@a.com",
    type: "message",
    content: { text: "hi", mime: "text/plain" },
    attachments: [],
    createdAt: "2025-03-01T12:00:00Z",
    metadata: [],
  };
  const reaction = {
    id: "rx_1",
    author: "bob@b.com",
    key: "+1",
    unicode: "\u{1F44D}",
    reference: { type: "message", id: "msg_1" },
    createdAt: "2025-03-01T12:01:00Z",
    metadata: [],
  };

  test("the reaction fixture is itself a valid Reaction", () => {
    expect(ReactionSchema.safeParse(reaction).success).toBe(true);
  });

  test("a page of messages (a tombstone included) is accepted", () => {
    const tombstone = { ...message, id: "msg_2", deletedAt: "2025-03-01T12:02:00Z" };
    const result = MessagesPageSchema.safeParse({
      items: [message, tombstone],
      page: {},
    });
    expect(result.success).toBe(true);
  });

  test("a page whose item is a Reaction is rejected", () => {
    const result = MessagesPageSchema.safeParse({
      items: [message, reaction],
      page: {},
    });
    expect(result.success).toBe(false);
  });

  test("a TimelineItem that is a Reaction is rejected", () => {
    expect(TimelineItemSchema.safeParse(reaction).success).toBe(false);
  });
});

describe("JoinCreateRequest: the optional join body (§5.7)", () => {
  test("`{}` and a string message are accepted", () => {
    expect(JoinCreateRequestSchema.safeParse({}).success).toBe(true);
    expect(JoinCreateRequestSchema.safeParse({ message: "hi" }).success).toBe(true);
  });

  test("a null or non-string message and a non-object body are rejected", () => {
    expect(JoinCreateRequestSchema.safeParse({ message: null }).success).toBe(false);
    expect(JoinCreateRequestSchema.safeParse({ message: 5 }).success).toBe(false);
    expect(JoinCreateRequestSchema.safeParse(null).success).toBe(false);
    expect(JoinCreateRequestSchema.safeParse([]).success).toBe(false);
  });
});
