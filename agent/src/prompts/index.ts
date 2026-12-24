/** Every prompt's wording. Defaults ship in defaults.yaml; `prompts.<group>.<name>` in config replaces one. */
import type { AppConfig } from "../config/index.ts";
import defaults from "./defaults.yaml";
import { PromptsSchema } from "./schema.ts";

type Prompts = Pick<AppConfig, "prompts">;

const PLACEHOLDER = /\{(\w+)\}/g;
const shipped = PromptsSchema.parse(defaults);

/** Placeholders the shipped wording fills in that `text` leaves out, like someone's permissions. */
function missing(text: string, base: string): string[] {
  return [...new Set(base.match(PLACEHOLDER))].filter(name => !text.includes(name));
}

/** Why a configured prompt can't be used; null when they all can. */
export function promptError(config: Prompts): string | null {
  for (const [group, entries] of Object.entries(config.prompts ?? {})) {
    for (const [name, text] of Object.entries(entries)) {
      const base = shipped[group]?.[name];
      if (!base) return `No prompt named ${group}.${name}`;
      const names = text.trim() ? missing(text, base) : [];
      if (names.length) return `prompts.${group}.${name} must keep ${names.join(", ")}`;
    }
  }
  return null;
}

/** Fills `{name}` from `values`. Wording that is blank or lost a placeholder falls back to the default. */
export function prompt(config: Prompts | undefined, path: string, values: Record<string, string | number> = {}): string {
  const [group, name] = path.split(".") as [string, string];
  const base = shipped[group]?.[name];
  if (!base) throw new Error(`No prompt named ${path}`);
  const custom = config?.prompts?.[group]?.[name];
  const text = custom?.trim() && !missing(custom, base).length ? custom : base;
  return text.replaceAll(PLACEHOLDER, (whole, key: string) => Object.hasOwn(values, key) ? String(values[key]) : whole);
}
