// Parity with the Python voice.py: the same cases (cases.ts) run through voice.py (parity_driver.py)
// and voice.ts, each against its own loopback server playing the same recorded provider replies.
// Every op's result or error, the requests the provider got, the stored settings and the clip files
// must be the same text. With voice.py present, uses portal/.venv or NAKO_PARITY_PYTHON.
// From portal/server: PARITY_RECORD=1 bun test voice/voice.test.ts
// PARITY_NO_PYTHON=1 uses only the recorded answers.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { PyTypeError } from "../pybase64.ts";
import { PyValueError } from "../pyjson.ts";
import { pyJson, pyParse, StoreError } from "../store/python.ts";
import { Store } from "../store/store.ts";
import { PyCrash } from "../transcript/py.ts";
import { cases, type VoiceCase } from "./cases.ts";
import { ClipMissing, kinds, pieces, speakable, Voice, VoiceCrash, words } from "./voice.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../.venv/bin/python");

const live = process.env.PARITY_NO_PYTHON !== "1" && ["voice", "store"].every(name =>
  existsSync(resolve(here, `../../dashboard/portal/${name}.py`)));
const record = process.env.PARITY_RECORD === "1";
const fixture = join(here, "expected.json");

type Request = { method: string; path: string; key: string | null; type: string | null; body: string };

function replay(case_: VoiceCase) {
  const replies = [...(case_.responses ?? [])], got: Request[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const body = Buffer.from(await request.arrayBuffer()).toString("latin1");
      got.push({ method: request.method, path: url.pathname + url.search, key: request.headers.get("xi-api-key"), type: request.headers.get("content-type"), body });
      const reply = replies.shift() ?? { status: 599, type: "text/plain", body: "no reply left" };
      return new Response(Buffer.from(reply.body, "latin1"), { status: reply.status, headers: { "Content-Type": reply.type } });
    },
  });
  return { server, base: `http://127.0.0.1:${server.port}`, got };
}

function outcome(op: string, error: unknown) {
  if (error instanceof PyValueError) return { error: ["ValueError", error.message] };
  if (error instanceof StoreError && error.badRequest) return { error: ["ValueError", error.message] };
  if (op === "clip_path" && error instanceof ClipMissing) return { error: ["LookupError"] };
  if (error instanceof VoiceCrash || error instanceof PyTypeError || error instanceof StoreError || error instanceof PyCrash) return { error: ["crash"] };
  throw error;
}

async function runCase(case_: VoiceCase, root: string) {
  mkdirSync(root, { recursive: true });
  const store = new Store(join(root, "portal.db"));
  for (const [key, value] of case_.seed ?? []) store.setMeta(key, pyParse(JSON.stringify(value)));
  const clips = join(root, "voice");
  for (const [name, text] of Object.entries(case_.clips ?? {})) {
    mkdirSync(clips, { recursive: true });
    writeFileSync(join(clips, name), text);
  }
  const { server, base, got } = replay(case_);
  let ids = 0;
  const voice = new Voice(store, clips, { base, uuidHex: () => (++ids).toString(16).padStart(12, "0") + "0".repeat(20) });
  const secrets = new Map(Object.entries(case_.secrets ?? {}));
  const secretOf = async (name: unknown) => (typeof name === "string" ? secrets.get(name) ?? null : null);
  const results: unknown[] = [];
  let lastClip: string | null = null;
  try {
    for (const step of case_.ops) {
      const args = (pyParse(JSON.stringify(step.args ?? [])) as unknown[]).map(a => (a === "$last" ? lastClip : a)) as never[];
      try {
        let value: unknown;
        if (step.op === "speak") {
          const [clip, said] = await voice.speak(args[0], secretOf);
          lastClip = clip;
          value = [clip, said];
        } else if (step.op === "options") value = await voice.options(args[0], secretOf);
        else if (step.op === "speakable") value = speakable(args[0]);
        else if (step.op === "pieces") value = pieces(args[0], ...(args.length > 1 ? [args[1]] : []));
        else if (step.op === "words") value = words(args[0], ...(args.length > 1 ? [args[1]] : []));
        else if (step.op === "kinds") value = kinds();
        else if (step.op === "clip_path") value = relative(root, voice.clipPath(args[0]));
        else if (step.op === "settings") value = voice.settings();
        else if (step.op === "put_provider") value = voice.putProvider(args[0]);
        else if (step.op === "remove_provider") value = voice.removeProvider(args[0]);
        else if (step.op === "set_active") value = voice.setActive(args[0]);
        else if (step.op === "set_speed") value = voice.setSpeed(args[0]);
        else throw new Error(`no op ${step.op}`);
        results.push({ ok: value });
      } catch (error) {
        results.push(outcome(step.op, error));
      }
    }
  } finally {
    server.stop(true);
    store.close();
  }
  const db = new Database(join(root, "portal.db"), { readonly: true });
  const meta = db.query("SELECT key, value FROM meta ORDER BY key").values();
  db.close();
  let files: Array<[string, string]> = [];
  try {
    files = readdirSync(clips).sort().map(name => [name, readFileSync(join(clips, name)).toString("latin1")]);
  } catch {
    files = [];
  }
  return pyJson({ results, requests: got, meta, clips: new Map(files) });
}

test("voice.ts gives the same results, requests, settings and clips as voice.py on every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-voice-parity-"));
  try {
    const all = cases();
    if (record && !live) throw new Error("Cannot re-record without the Python voice module");
    let expected: string[];
    if (live) {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(all));
      const out = Bun.spawnSync([python, "-I", join(here, "parity_driver.py"), "run", file, join(root, "py")], { stdout: "pipe", stderr: "pipe" });
      if (out.exitCode !== 0) throw new Error(`parity_driver failed:\n${out.stderr.toString()}`);
      expected = out.stdout.toString().split("\n").slice(0, -1);
      const rendered = JSON.stringify(expected, null, 2) + "\n";
      if (record) writeFileSync(fixture, rendered);
      else if (!existsSync(fixture) || readFileSync(fixture, "utf8") !== rendered) {
        throw new Error("Python voice answers changed; re-record with PARITY_RECORD=1 bun test voice/voice.test.ts");
      }
    } else {
      expected = JSON.parse(readFileSync(fixture, "utf8")) as string[];
    }
    expect(expected.length).toBe(all.length);
    let ops = 0;
    for (const [i, case_] of all.entries()) {
      const actual = await runCase(case_, join(root, "bun", String(i)));
      expect({ case: case_.name, line: actual }).toEqual({ case: case_.name, line: expected[i]! });
      ops += case_.ops.length;
    }
    console.log(`voice parity: ${all.length} cases, ${ops} calls, every line equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
