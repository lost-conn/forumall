/** The operator's commands: how they are typed, and what the CLI sends the server. */
import { z } from "zod";

export const OperatorCommandSchema = z.discriminatedUnion("command", [
  z.object({ command: z.literal("list") }),
  z.object({ command: z.literal("settle"), groupId: z.string(), user: z.string() }),
  z.object({ command: z.literal("add-member"), groupId: z.string(), user: z.string() }),
  z.object({ command: z.literal("remove"), groupId: z.string(), confirmed: z.boolean() }),
]);
export type OperatorCommand = z.infer<typeof OperatorCommandSchema>;

/** What the server answers: what it did (or lists), or why it did nothing. */
export const OperatorAnswerSchema = z.union([
  z.object({ lines: z.array(z.string()) }),
  z.object({ error: z.string() }),
]);
export type OperatorAnswer = z.infer<typeof OperatorAnswerSchema>;

export const USAGE = `Operator commands for groups whose ownership is disputed (OFSCP §5.7). They are
carried out by the running server, so connected clients are told at once.

  groups list
      The disputed groups, who holds role owner and who can be named the owner.
  groups settle <groupId> <handle@domain>
      Make that member, who must have a full account, the group's owner. Every other
      member with role owner is demoted to admin (a guest to guest).
  groups add-member <groupId> <handle@domain>
      Only when no member has a full account: add this account of this provider, with
      role member, to be named with "groups settle".
  groups remove <groupId> [--yes]
      Only when no member has a full account: remove the group with its channels and
      messages, for good. Without --yes it says what it would remove, and removes
      nothing.

See "Groups whose owner is unsettled" in README.md.`;

/** The command in `args` (without the program); `null` when it is not one. */
export function parseCommand(args: readonly string[]): OperatorCommand | null {
  const [area, command, groupId, last, ...rest] = args;
  if (area !== "groups" || rest.length > 0) return null;
  if (command === "list") return groupId === undefined ? { command } : null;
  if (groupId === undefined) return null;
  if (command === "remove") {
    if (last !== undefined && last !== "--yes") return null;
    return { command, groupId, confirmed: last === "--yes" };
  }
  if ((command !== "settle" && command !== "add-member") || last === undefined) return null;
  return { command, groupId, user: last };
}
