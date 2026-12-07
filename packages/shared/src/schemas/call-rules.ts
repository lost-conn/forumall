/**
 * Internal refinement helpers for the call schemas (`calls.ts`,
 * `ws-call-frames.ts`): the JSON Schemas' `if`/`then` rules of
 * `defs/calls.json` and `ws/call-*.json`. Not re-exported from the package
 * barrel.
 */
import { z } from "zod";

/** Adds the §9.5 rule: a participant who is deafened is muted. */
export function deafenedIsMuted(
  v: { deafened?: boolean; muted?: boolean },
  ctx: z.RefinementCtx,
): void {
  if (v.deafened === true && v.muted !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["muted"],
      message: "deafened requires muted",
    });
  }
}

/** Adds an issue for each of `keys` that `v` lacks. */
export function requireKeys(
  v: Record<string, unknown>,
  keys: readonly string[],
  ctx: z.RefinementCtx,
) {
  for (const key of keys) {
    if (v[key] === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "required" });
    }
  }
}

/** Adds an issue for each of `keys` that `v` carries. */
export function forbidKeys(
  v: Record<string, unknown>,
  keys: readonly string[],
  ctx: z.RefinementCtx,
) {
  for (const key of keys) {
    if (v[key] !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "not allowed here" });
    }
  }
}

/** The fields of a `call.signal` that {@link checkSignalKind} reads. */
interface SignalFields {
  readonly kind: "offer" | "answer" | "ice";
  readonly description?: { readonly type: "offer" | "answer" };
  readonly [key: string]: unknown;
}

/**
 * The §9.4 rule of a `call.signal`: an `offer` or `answer` carries a
 * description of that type and its track labels, an `ice` a candidate.
 */
export function checkSignalKind(signal: SignalFields, ctx: z.RefinementCtx): void {
  if (signal.kind === "ice") {
    requireKeys(signal, ["candidate"], ctx);
    return;
  }
  requireKeys(signal, ["description", "tracks"], ctx);
  if (signal.description && signal.description.type !== signal.kind) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["description", "type"],
      message: `a ${signal.kind} signal carries a description of type ${signal.kind}`,
    });
  }
}
