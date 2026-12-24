import { z } from "zod";
import type { ToolContext } from "../providers/types.ts";
import { checkSecretName, type SecretsVault } from "../vault/vault.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

export type SecretRequest = { sessionId: string; name: string; note: string; reason: string };

export function createSecretTools(deps: {
  vault: SecretsVault;
  /** Shows the user a card where they can type the secret into the vault (Portal). */
  onSecretRequest?: (req: SecretRequest, ctx: ToolContext) => void | Promise<void>;
}): RegisteredTool[] {
  const list = defineTool({
    name: "secret_list", deferred: true,
    description: "The secrets stored on this machine: names, notes and who added them. Never returns values.",
    parameters: z.object({}),
    execute: async () => ({
      secrets: deps.vault.list().map((s) => ({ name: s.name, note: s.note, origin: s.origin, updated_at: s.updated_at })),
    }),
  });

  const request = defineTool({
    name: "secret_request", deferred: true,
    description:
      "Ask the user to store a secret (password, API key, token) in the vault through a secure card, instead of pasting it in chat. Use the stored name afterwards; the value never enters the conversation.",
    parameters: z.object({
      name: z.string(),
      note: z.string().max(500).default(""),
      reason: z.string().default(""),
    }),
    execute: async ({ name, note, reason }, ctx) => {
      const valid = checkSecretName(name);
      if (!deps.onSecretRequest) return { error: "No chat surface is connected that can show a secret request" };
      await deps.onSecretRequest({ sessionId: ctx.sessionId, name: valid, note, reason }, ctx);
      return { requested: true, name: valid, status: "pending", already_stored: deps.vault.about(valid) !== null };
    },
  });

  const share = defineTool({
    name: "secret_share",
    description:
      "Let the user see a stored secret: returns a SECRET:<NAME> line to put on its own line in your reply, which the chat renders as a reveal button. The value never enters the conversation.",
    parameters: z.object({ name: z.string() }),
    execute: async ({ name }) => {
      const valid = checkSecretName(name);
      if (!deps.vault.about(valid)) return { error: `No secret named ${valid}` };
      return { line: `SECRET:${valid}` };
    },
  });

  return [list, request, share];
}
