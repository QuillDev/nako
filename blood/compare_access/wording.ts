/** Made-up wording for some prompts, as an owner may save it. A blank one, or one that lost a placeholder, must fall back to the shipped wording. */
import { load } from "./checkout.ts";
const shipped = (await load("agent/src/prompts/defaults.yaml")).default as Record<string, Record<string, string>>;
export function wording(rnd: () => number) {
  if (rnd() < .5) return {};
  const prompts: Record<string, Record<string, string>> = {};
  for (const [group, entries] of Object.entries(shipped)) for (const [name, text] of Object.entries(entries)) {
    if (rnd() > .3) continue;
    const held = [...new Set(text.match(/\{\w+\}/g) ?? [])], way = rnd();
    (prompts[group] ??= {})[name] = way < .1 ? " \n" : way < .2 ? `LOST ${group}.${name} ${held.slice(1).join(" ")}` : `OWN ${group}.${name} é {other} ${held.join(" ")}`;
  }
  return { prompts };
}
