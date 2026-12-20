import { z } from "zod";

export const DesktopInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("motion"), x: z.uint32(), y: z.uint32() }),
  z.object({ kind: z.literal("button"), right: z.boolean(), down: z.boolean() }),
  z.object({ kind: z.literal("scroll"), dx: z.number(), dy: z.number() }),
  z.object({ kind: z.literal("key"), code: z.uint32(), down: z.boolean() }),
  z.object({ kind: z.literal("text"), value: z.string() }),
  z.object({ kind: z.literal("release") }),
]);
export const SkydiveCommand = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("direct"), text: z.string() }),
  z.object({ kind: z.literal("nako"), text: z.string() }),
  z.object({ kind: z.literal("call") }),
  z.object({ kind: z.literal("guided_call") }),
  z.object({ kind: z.literal("audio"), pcm: z.string().optional(), text: z.string().optional() }),
  z.object({ kind: z.literal("stop") }),
]);
export const SkydiveState = z.enum(["running", "queued", "waiting", "recent"]);
export const SkydiveActivity = z.object({ label: z.string(), state: SkydiveState, session: z.string().optional() });
export type SkydiveActivity = z.infer<typeof SkydiveActivity>;
export const SkydiveStatus = z.object({
  active: z.boolean(), takeover: z.boolean().optional(), message: z.string(), audio: z.string().optional(), activity: SkydiveActivity.array().optional(),
});
export const AccountChoice = z.object({ id: z.string(), accounts: z.string().array() });
export const AccountPointer = z.object({ id: z.string(), index: z.uint32(), select: z.boolean() });
export const DesktopRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("open"), instance: z.string() }),
  z.object({ action: z.literal("frame"), ticket: z.string(), previous: z.string() }),
  z.object({ action: z.literal("input"), ticket: z.string(), events: DesktopInput.array(), revision: z.uint32().optional(), pointer: AccountPointer.optional(), checkFocus: z.boolean().optional(), skydive: SkydiveCommand.optional() }),
  z.object({ action: z.literal("close"), ticket: z.string() }),
]);
export const DesktopReply = z.object({
  localDive: z.boolean().optional(),
  revision: z.uint32().optional(), signingIn: z.string().optional(), choice: AccountChoice.optional(),
  skydive: SkydiveStatus.optional(), ticket: z.string(), editable: z.boolean().optional(), stream: z.boolean().optional(), hash: z.string().optional(), jpeg: z.string().optional() });
