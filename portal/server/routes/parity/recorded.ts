import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function routeParity(test: string, ...modules: string[]) {
  const here = import.meta.dir;
  const path = join(here, `${test === "parity" ? "expected" : `${test}.expected`}.json`);
  const command = `PARITY_RECORD=1 bun test routes/parity/${test}.test.ts`;
  const live = process.env.PARITY_NO_PYTHON !== "1" && ["server", "store", ...modules].every((name) =>
    existsSync(resolve(here, `../../../dashboard/portal/${name}.py`)));
  const record = process.env.PARITY_RECORD === "1";
  const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");
  return {
    python,
    async answers<T>(run: () => T[] | Promise<T[]>): Promise<T[]> {
      if (record && !live) throw new Error(`Cannot re-record ${test} without the Python portal modules`);
      if (!live) return JSON.parse(readFileSync(path, "utf8")) as T[];
      const answers = await run();
      const text = `[\n${answers.map((row) => JSON.stringify(row)).join(",\n")}\n]\n`;
      if (record) writeFileSync(path, text);
      else if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
        throw new Error(`Python ${test} answers changed; re-record with ${command}`);
      }
      return answers;
    },
  };
}
