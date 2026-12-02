/** Writes the flip's route table: routes.json with every row marked native, so Bun answers every
 * route on both listeners and owns the loopback `/gateway`, which is what turns the flip on in
 * front-main.ts. The committed routes.json is left as it is; switching the live portal over is a
 * separate step.
 *
 *     bun portal/server/parity/flip.ts <out.json>
 *
 * Then run the harness with it: `.venv/bin/python -I server/parity/harness.py --routes <out.json>`. */
import type { Route } from "../front.ts";

const out = process.argv[2];
if (!out) throw new Error("Usage: bun parity/flip.ts <out.json>");
const table: Route[] = await Bun.file(new URL("routes.json", import.meta.url).pathname).json();
const flipped = table.map((route) => ({ ...route, mode: "native" as const }));
await Bun.write(out, `${JSON.stringify(flipped, null, 1)}\n`);
console.log(`${flipped.filter((r, i) => r.mode !== table[i]!.mode).length} rows flipped, ${flipped.length} native`);
