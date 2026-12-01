/**
 * What the banner and the settings toggle say about Web Push, as pure functions of
 * its real state, so this runs in Bun without a browser env.
 */
import { describe, expect, test } from "bun:test";

import { pushDetailText, pushFailureText, pushPromptKind } from "../src/lib/push-text.ts";
import type { PushStatus } from "../src/lib/push.ts";

const INVITED = {
  status: { kind: "off" } as PushStatus,
  permission: "default" as NotificationPermission,
  wasOnForSomeone: false,
  dismissed: false,
};

describe("pushPromptKind", () => {
  test("available, off, un-asked and not dismissed → invite", () => {
    expect(pushPromptKind(INVITED)).toBe("invite");
  });

  const others: PushStatus[] = [
    { kind: "on" },
    { kind: "unsupported" },
    { kind: "blocked" },
    { kind: "not_offered" },
    { kind: "elsewhere" },
    { kind: "failed", message: "x" },
  ];
  for (const status of [null, ...others]) {
    test(`${status?.kind ?? "not known yet"} → nothing, whatever the rest`, () => {
      for (const wasOnForSomeone of [true, false]) {
        expect(pushPromptKind({ ...INVITED, status, wasOnForSomeone })).toBeNull();
      }
    });
  }

  for (const permission of ["granted", "denied"] as const) {
    test(`permission '${permission}' → no invitation`, () => {
      expect(pushPromptKind({ ...INVITED, permission })).toBeNull();
    });
  }

  test("previously dismissed → no invitation", () => {
    expect(pushPromptKind({ ...INVITED, dismissed: true })).toBeNull();
  });

  test("on before choices were per account → asks, dismissed invitation or not", () => {
    for (const permission of ["granted", "default"] as const) {
      const args = { ...INVITED, permission, wasOnForSomeone: true, dismissed: true };
      expect(pushPromptKind(args)).toBe("resume");
    }
    const denied = { ...INVITED, permission: "denied" as const, wasOnForSomeone: true };
    expect(pushPromptKind(denied)).toBeNull();
  });

  test("on, but the browser's permission was reset → asks", () => {
    const status = { kind: "permission" } as const;
    expect(pushPromptKind({ ...INVITED, status, dismissed: true })).toBe("resume");
  });
});

describe("what is said", () => {
  test("a provider without Web Push is named as the reason", () => {
    const status = { kind: "not_offered" } as const;
    expect(pushFailureText(status)).toContain("provider does not offer push");
    expect(pushDetailText(status, true, false)).toBe(pushFailureText(status));
  });

  test("a tab of an account the browser has left says so", () => {
    const status = { kind: "elsewhere" } as const;
    expect(pushFailureText(status)).toContain("no longer signed in to this account");
    expect(pushDetailText(status, true, false)).toBe(pushFailureText(status));
  });

  test("a failure says what went wrong, and what can be done if push is wanted", () => {
    const status = { kind: "failed", message: "It broke." } as const;
    expect(pushFailureText(status)).toBe("Push could not be turned on. It broke.");
    expect(pushDetailText(status, true, false)).toContain("It broke. Turn it on to try again");
    expect(pushDetailText(status, false, false)).toBe("It broke.");
  });

  test("off says so differently if it was on before an update", () => {
    const off = { kind: "off" } as const;
    expect(pushDetailText(off, false, true)).toContain("Turn it on again");
    expect(pushDetailText(off, false, false)).not.toContain("again");
    expect(pushDetailText({ kind: "on" }, true, true)).not.toContain("again");
    expect(pushDetailText({ kind: "permission" }, true, false)).toContain("permission again");
    expect(pushDetailText(null, true, false)).toBe("Checking…");
  });
});
