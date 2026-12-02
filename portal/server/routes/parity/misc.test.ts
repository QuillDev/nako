// From portal/server: PARITY_RECORD=1 bun test routes/parity/misc.test.ts
// PARITY_NO_PYTHON=1 uses the recorded answers without starting Python.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import type { AgentCall, Hub as HubApi } from "../../hub/api.ts";
import { Hub } from "../../hub/hub.ts";
import { MachineLoad } from "../../machine/machine_load.ts";
import { PRService } from "../../prs/io.ts";
import { PyValueError } from "../../pyjson.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyGet, pyJson, type Dict } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { Voice } from "../../voice/voice.ts";
import { groupHandlers } from "../groups.ts";
import { miscRoutes } from "../misc.ts";
import { miscCases, session } from "./misc_cases.ts";
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("misc", "hub", "machine_load", "prs", "voice");
const origin = portalOrigin("https://portal.example.test");
const voice = { active: "example", providers: [{ id: "example", kind: "elevenlabs", secret: "EXAMPLE_VOICE_KEY", model: "example-model", voice: "example-voice", voice_name: "Example" }], speed: 1.0 };
const proc = { stat: "cpu  100 0 40 900 0 0 0 0\n", meminfo: "MemTotal: 4000 kB\nMemAvailable: 1000 kB\n" };
type Case = typeof miscCases[number];

function fakeAgent(c: Case, calls: unknown[][]): AgentCall {
  const offered = [{ provider: "fast", label: "Fast Co", models: ["tiny", "small"] }];
  const catalog = [...offered, { provider: "big", label: "Big Co", models: ["large"] }];
  let pick = { effort: "medium", speed: "normal", efforts: ["none", "low", "medium", "high", "max"], speeds: ["normal", "fast", "auto", "cold"], provider: "fast", model: "tiny" };
  let signoff = { provider: "auto", model: "" };
  return async (method, ...args) => {
    // Python dispatches synchronous backend methods on worker threads; the calls within
    // one gather are recorded without assuming a particular worker's scheduling.
    calls.push([method, ...args]);
    switch (method) {
      case "model": return c.disabled ? null : pick;
      case "models": return c.disabled ? [] : catalog;
      case "set_model_options": {
        const body = args[0];
        if (!(body instanceof Map) || !body.size) throw new PyValueError("Invalid model settings");
        pick = { ...pick, ...Object.fromEntries(body) };
        return pick;
      }
      case "sign_off_model": return signoff;
      case "sign_off_models": return offered;
      case "set_sign_off_model": signoff = { provider: String(args[0]), model: String(args[1]) }; return null;
      case "secret": return args[0] !== "EXAMPLE_VOICE_KEY" || c.noKey ? null : c.badKey ? "bad" : "synthetic";
      case "chat_of": return args[0] === session ? "example-chat" : null;
      default: throw new Error(`unexpected agent call ${method}`);
    }
  };
}

async function runCase(c: Case, root: string, base: string) {
  const dir = join(root, "proc");
  mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(proc)) writeFileSync(join(dir, name), data);
  const store = new Store(join(root, "portal.db"));
  try {
    const passkey = new TextEncoder().encode("passkey");
    store.addCredential(passkey, new TextEncoder().encode("key"), 0, "phone");
    const token = store.startLogin(passkey);
    if (!c.noVoice) store.setMeta("voice:default", voice);
    const frames: unknown[] = [], calls: unknown[][] = [];
    const hub = new Hub(fakeAgent(c, calls)) as unknown as HubApi;
    hub.connected = !c.offline;
    hub.broadcast = async (frame) => { frames.push(frame); };
    let collects = 0;
    const prs = new PRService({ session_prs: () => store.sessionPrs(), set_session_pr_state: () => { throw new Error("unexpected PR state change"); }, chat_groups: () => store.chatGroups() }, null, {
      collector: viewer => ({ viewer: viewer || "example", taken_at: 1700000000 + ++collects, prs: [], merged: [] }),
      clock: () => 0, onUpdate: () => hub.broadcast({ kind: "prs.changed" }),
    });
    const groups = groupHandlers({ store, hub, inspector: null, readOnly: false, clock: () => 0 });
    const app = portal(origin, miscRoutes(store, origin, hub, {
      prs: c.disabled ? null : prs, machineLoad: c.disabled ? null : new MachineLoad(dir, { clock: () => 0 }),
      voice: new Voice(store, join(root, "voice"), { base }), setThreadMeta: groups.setThreadMeta,
    }));
    const out: unknown[][] = [];
    for (const step of c.requests) {
      if (step.stat !== undefined) writeFileSync(join(dir, "stat"), step.stat);
      const headers = new Headers({ Host: "portal.example.test", Origin: step.elsewhere ? "https://elsewhere.example.test" : origin.origin });
      if (!step.signedOut) headers.set("Cookie", `__Host-portal=${token}`);
      if (step.encoding !== undefined) headers.set("Accept-Encoding", step.encoding);
      if (step.body !== undefined) headers.set("Content-Type", "application/json");
      const res = await app(new Request(`http://127.0.0.1${step.path}`, { method: step.method, headers, body: step.body }));
      const bytes = Buffer.from(await res.arrayBuffer());
      const length = res.headers.get("Content-Length") ?? String(bytes.length);
      out.push([res.status, res.headers.get("Content-Type"), res.headers.get("Content-Encoding"), length,
        step.method === "HEAD" ? "" : bytes.toString("hex"), calls.splice(0), frames.splice(0), store.meta("signoff", null), store.threadMetaMap()]);
    }
    return out;
  } finally {
    store.close();
  }
}

function fakeVoice() {
  const calls: unknown[][] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url), key = request.headers.get("xi-api-key");
    const body = request.method === "POST" ? await request.json() as Dict : null;
    calls.push([request.method, url.pathname + url.search, key, body]);
    if (key !== "synthetic") return Response.json({}, { status: 401 });
    if (url.pathname === "/v1/models") return Response.json([{ model_id: "example-model", name: "Example", can_do_text_to_speech: true }]);
    if (url.pathname === "/v2/voices") return Response.json({ voices: [{ voice_id: "example-voice", name: "Example" }] });
    if (body && url.pathname === "/v1/text-to-speech/example-voice/with-timestamps") {
      const characters = [...String(pyGet(body, "text"))];
      return Response.json({ audio_base64: "SUQz", alignment: { characters, character_start_times_seconds: characters.map((_, i) => i / 10), character_end_times_seconds: characters.map((_, i) => (i + 1) / 10) } });
    }
    return new Response(null, { status: 404 });
  } });
  return { server, calls };
}

/** The only unordered calls are distinct reads started together by Python's gather. */
function ordered(calls: unknown[][]) {
  const simultaneous = new Map([["model", "models"], ["sign_off_model", "sign_off_models"]]);
  for (let i = 1; i < calls.length; i++) {
    if (simultaneous.get(String(calls[i]![0])) === calls[i - 1]![0]) {
      [calls[i - 1], calls[i]] = [calls[i]!, calls[i - 1]!];
    }
  }
  return calls;
}

// Same HTTP coding and exact decoded JSON. The compressors can produce different wire bytes;
// each declared length must still match its own payload before we compare the decoded bytes.
function normalizeEncoding(reply: unknown[], coding: unknown, method: string) {
  if (coding !== "gzip" && coding !== "deflate") return;
  expect(Number(reply[3])).toBeGreaterThan(0);
  if (method !== "HEAD") {
    const encoded = Buffer.from(String(reply[4]), "hex");
    expect(encoded.length).toBe(Number(reply[3]));
    reply[4] = (coding === "gzip" ? gunzipSync : inflateSync)(encoded).toString("hex");
  }
  reply[3] = null;
}

test("misc routes match Python's replies, agent calls, broadcasts and saved settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-misc-parity-"));
  const { server, calls } = fakeVoice();
  try {
    const base = server.url.origin;
    const expected = await parity.answers(async () => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify({ cases: miscCases, base, voice, proc }));
      // Async so the fake provider in this same process can answer the Python requests.
      const run = Bun.spawn([parity.python, "-I", join(here, "misc_driver.py"), file, root], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TMPDIR: root } });
      const [stdout, stderr, exit] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      if (exit !== 0) throw new Error(`misc_driver.py failed:\n${stderr}`);
      const rows = stdout.trimEnd().split("\n").map(line => JSON.parse(line) as unknown[][]);
      const voiceRequests = calls.splice(0);
      expect(rows.length).toBe(miscCases.length);
      return rows.map((responses, i) => {
        for (const [j, reply] of responses.entries()) {
          reply[5] = ordered(reply[5] as unknown[][]);
          normalizeEncoding(reply, reply[2], miscCases[i]!.requests[j]!.method);
        }
        // Provider calls are compared in order across the whole run, not per request.
        return i === rows.length - 1 ? { responses, voiceRequests } : { responses };
      });
    });
    expect(expected.length).toBe(miscCases.length);
    for (const [i, c] of miscCases.entries()) {
      const actual = await runCase(c, join(root, `bun-${i}`), base);
      expect(actual.length, c.name).toBe(expected[i]!.responses.length);
      for (const [j, result] of actual.entries()) {
        const want = expected[i]!.responses[j]!;
        result[5] = ordered(JSON.parse(pyJson(result[5])) as unknown[][]);
        result[8] = JSON.parse(pyJson(result[8]));
        normalizeEncoding(result, want[2], c.requests[j]!.method);
        expect(result, `${c.name}: ${c.requests[j]!.method} ${c.requests[j]!.path}`).toEqual(want);
      }
    }
    const voiceRequests = expected.at(-1)!.voiceRequests!;
    expect(calls).toEqual(voiceRequests);
    expect(voiceRequests.some(call => call[0] === "POST")).toBe(true);
    console.log(`misc parity: ${miscCases.length} cases, ${miscCases.flatMap(c => c.requests).length} responses, ${voiceRequests.length} provider requests`);
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
