import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The answers recorded for a route test (`<test>.expected.json`, or `expected.json` for parity.test.ts). */
export function recorded<T>(test: string): T[] {
  return JSON.parse(readFileSync(join(import.meta.dir, `${test === "parity" ? "expected" : `${test}.expected`}.json`), "utf8")) as T[];
}
