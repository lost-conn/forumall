/** The `avatar` member of a group settings save (spec §5.5): sent only to change it. */
import { describe, expect, test } from "bun:test";

import { avatarEdit } from "../src/lib/group-avatar.ts";

const OLD = "https://a.test/api/media/att_old";
const NEW = "https://a.test/api/media/att_new";

describe("avatarEdit", () => {
  test("an unchanged avatar is not sent", () => {
    expect(avatarEdit(OLD, OLD)).toEqual({ ok: true, patch: {} });
    expect(avatarEdit(OLD, ` ${OLD} `)).toEqual({ ok: true, patch: {} });
    expect(avatarEdit(undefined, "")).toEqual({ ok: true, patch: {} });
  });

  test("a removed avatar is sent as null", () => {
    expect(avatarEdit(OLD, "")).toEqual({ ok: true, patch: { avatar: null } });
  });

  test("a new avatar is sent", () => {
    expect(avatarEdit(OLD, NEW)).toEqual({ ok: true, patch: { avatar: NEW } });
    expect(avatarEdit(undefined, NEW)).toEqual({ ok: true, patch: { avatar: NEW } });
  });

  test("a new avatar that is not https is refused before sending", () => {
    expect(avatarEdit(OLD, "http://a.test/x.png").ok).toBe(false);
  });
});
