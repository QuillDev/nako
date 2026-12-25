/**
 * Keeps Blood's prompt wording the same as the TypeScript's defaults.yaml.
 *   bun compare/prompts.ts write <TypeScript checkout>                    writes agent/prompts/defaults.blood
 *   bun compare/prompts.ts check <TypeScript checkout> <compare binary>   asks both versions for every prompt, with made-up settings
 */
import "./offline.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const [how, checkout, binary] = process.argv.slice(2), ts = resolve(checkout!);
const defaults = (Bun as any).YAML.parse(await Bun.file(join(ts, "agent/src/prompts/defaults.yaml")).text()) as Record<string, Record<string, string>>;
const all = Object.entries(defaults).flatMap(([g, e]) => Object.entries(e).map(([k, v]) => [`${g}.${k}`, v] as const));
if (how === "write") {
  const raw = (s: string) => { if (s.includes('"##')) throw new Error("needs a longer quote"); return `r##"${s}"##`; };
  await Bun.write(join(import.meta.dir, "../agent/prompts/defaults.blood"), `/// Every prompt's shipped wording. Written by compare/prompts.ts from the TypeScript's defaults.yaml, so change it there.\nnamespace nako_agent.prompts\n\npriv fn shipped(path: str) -> Option<str> {\n    match path {\n${all.map(([k, v]) => `        "${k}" => .Some(${raw(v)}),`).join("\n")}\n        _ => .None,\n    }\n}\n\npub fn shipped_names() -> Vec<str> {\n    [${all.map(([k]) => `"${k}"`).join(", ")}]\n}\n`);
  console.log(all.length, "prompts"); process.exit(0);
}
const { prompt, promptError } = await import(join(ts, "agent/src/prompts/index.ts"));
const cases: { config: any; path: string; values: [string, string][]; want: string; error: string }[] = [];
for (const [path, text] of all) {
  const [g, k] = path.split(".") as [string, string], names = [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]!))], held = names.map(n => `{${n}}`).join(" ");
  const values = names.map((n, i) => [n, i % 2 ? `é {${names[0]}} $1` : `value of ${n}`] as [string, string]);
  for (const custom of [undefined, "", " \n", "Short wording.", ` New {other} wording ${held} ${held}\n`, `${names.slice(1).map(n => `{${n}}`).join(" ")} one missing`]) for (const given of [values, values.slice(1)]) {
    const config = custom === undefined ? {} : { prompts: { [g]: { [k]: custom } } };
    cases.push({ config, path, values: given, want: prompt(config, path, Object.fromEntries(given)), error: promptError(config) ?? "" });
  }
}
for (const config of [{ prompts: { person: { typo: "x" } } }, { prompts: { nobody: { x: "" } } }, { prompts: {} }]) cases.push({ config, path: "agent.lookup", values: [], want: prompt(config, "agent.lookup"), error: promptError(config) ?? "" });
const dir = mkdtempSync(join(tmpdir(), "nako-prompts-")), file = join(dir, "cases.jsonl"); writeFileSync(file, cases.map(c => JSON.stringify(c)).join("\n"));
const run = Bun.spawnSync([resolve(binary!), "prompts", file], { env: { PATH: "/usr/bin:/bin" } }); rmSync(dir, { recursive: true, force: true });
const got = run.stdout.toString().trimEnd().split("\n").map(l => { try { return JSON.parse(l); } catch { return [l]; } }); let bad = 0;
for (const [i, c] of cases.entries()) if (got[i]?.[0] !== c.want || got[i]?.[1] !== c.error) { if (bad++ < 5) console.log("WRONG", c.path, JSON.stringify(c.config).slice(0, 200), "\n  ts   ", JSON.stringify([c.want, c.error]).slice(0, 500), "\n  blood", JSON.stringify(got[i])?.slice(0, 500)); }
if (run.exitCode) console.log(run.stderr.toString().slice(-600)); console.log(`${all.length} prompts, ${cases.length} cases, ${bad} differ`); process.exit(bad || run.exitCode ? 1 : 0);
