// Runs the shared cases through the port, printing the same lines driver.py prints.
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pyFloat } from "../../store/python.ts";
import { MachineLoad, WARN_AT, WINDOW } from "../machine_load.ts";
import { PyError } from "../py.ts";
import type { Case, FileSpec, Step } from "./cases.ts";

/** The tagged JSON driver.encode prints. Ints are bigint or whole numbers flagged by `ints`. */
export function encode(value: unknown): unknown {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "string") return value ?? null;
  if (typeof value === "bigint") return { int: intText(value) };
  if (typeof value === "number") return { float: pyFloat(value) };
  if (value instanceof Int) return { int: String(value.value) };
  if (Array.isArray(value)) return value.map(encode);
  return Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, encode(v)]));
}

/** str(int): CPython refuses past 4300 digits, as json.dumps on the route would too. */
function intText(value: bigint): string {
  const text = value.toString();
  if (text.replace("-", "").length > 4300) {
    throw new PyError("ValueError", "Exceeds the limit (4300 digits) for integer string conversion; use sys.set_int_max_str_digits() to increase the limit");
  }
  return text;
}

/** A JS number that Python holds as an int. */
export class Int {
  constructor(readonly value: number) {}
}

export function put(base: string, files: Record<string, FileSpec>) {
  for (const [name, spec] of Object.entries(files)) {
    const path = join(base, name);
    if (existsSync(path) || isLink(path)) rmSync(path, { recursive: true, force: true });
    if (spec === null) continue;
    mkdirSync(dirname(path), { recursive: true });
    if (typeof spec === "string") writeFileSync(path, spec);
    else if ("hex" in spec) writeFileSync(path, Buffer.from(spec.hex, "hex"));
    else mkdirSync(path);
  }
}

const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

export function attempt(call: () => unknown) {
  try {
    return { ok: encode(call()) };
  } catch (error) {
    if (!(error instanceof PyError)) throw error;
    return { error: [error.type, error.message] };
  }
}

/** What Python raises using `load` after its constructor failed (it is still None). */
const loaded = (load: MachineLoad | undefined, attr: string) => {
  if (!load) throw new PyError("AttributeError", `'NoneType' object has no attribute '${attr}'`);
  return load;
};

class Clock {
  now = 0;
  calls = 0;
  tick = () => {
    this.calls++;
    return this.now;
  };
}

function runLoad(c: Case, base: string) {
  const clock = new Clock();
  let load: MachineLoad | undefined;
  const out: unknown[] = [];
  for (const step of c.steps as Step[]) {
    if (step.now !== undefined) clock.now = step.now;
    if (step.op === "files") {
      put(base, step.files as Record<string, FileSpec>);
      out.push(null);
    } else if (step.op === "new") {
      const proc = join(base, (step.proc as string | undefined) ?? "proc");
      const window = step.window as number | undefined;
      out.push(attempt(() => {
        load = new MachineLoad(proc, { clock: clock.tick, ...(window === undefined ? {} : { window }) });
        return load.available;
      }));
    } else if (step.op === "available") out.push(attempt(() => loaded(load, "available").available));
    else if (step.op === "read") out.push(attempt(() => loaded(load, "read").read()));
    else if (step.op === "samples") out.push(attempt(() => loaded(load, "samples").samples));
    else throw new Error(`unknown op ${step.op}`);
  }
  return { steps: out, clock_calls: clock.calls, consts: encode([new Int(WARN_AT), WINDOW]) };
}

const RUNNERS: Record<string, (c: Case, base: string) => object> = { machine_load: runLoad };

export function runCases(cases: Case[], root: string): string[] {
  return cases.map((c, i) => {
    const base = join(root, String(i));
    rmSync(base, { recursive: true, force: true });
    mkdirSync(base, { recursive: true });
    return JSON.stringify({ case: c.name, ...RUNNERS[c.module]!(c, base) });
  });
}
