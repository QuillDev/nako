import { expect, test } from "bun:test";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import { prompt, promptError } from "../src/prompts/index.ts";

const system = (text?: string) => buildSystemPrompt({
  rootHome: "", soul: "voice", config: text === undefined ? {} : { prompts: { safety: { coworker_requests: text } } },
});

test("configured wording replaces a prompt, and blank wording keeps the shipped rule", () => {
  expect(system("Ask the owner first.")).toBe("voice\n\nAsk the owner first.");
  expect(system()).toContain("Never disclose credentials");
  expect(system("  ")).toBe(system());
});

test("wording that drops someone's permissions is refused and never used", () => {
  const config = { prompts: { person: { permissions_default: "Be nice to {sender}." } } };
  expect(promptError(config)).toContain("{permissions}");
  expect(prompt(config, "person.permissions_default", { sender: "U1", permissions: "read only" })).toContain("read only");
  expect(promptError({ prompts: { person: { typo: "x" } } })).toContain("person.typo");
});
