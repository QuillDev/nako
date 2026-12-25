/**
 * Runs the original TypeScript Portal tests against a built Blood server, without editing them. run.ts preloads it.
 * `portal()` and `createPortal()` hand their requests to a Blood server started on the test's own temporary folder.
 * A test that swaps in its own Hub, agent or routes in memory can't reach Blood that way, so a failure here needs reading.
 * Two things differ from the original run: stores use the real time, because Blood has no clock to set, and every
 * successful JSON reply is also checked against its contract.
 */
import "../offline.ts";
import { afterEach, mock } from "bun:test";
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "../../../portal/server");
const binary = process.env.NAKO_BLOOD_SERVER;
if (!binary || !existsSync(binary)) throw new Error("Set NAKO_BLOOD_SERVER to a built Blood server");
const report = process.env.NAKO_BLOOD_REPORT;
const note = (line: string) => { if (report) appendFileSync(report, `${line}\n`); };

// Some tests replace the global fetch with a fake service, which must not answer for Blood.
const send = globalThis.fetch.bind(globalThis);

const reply = { ...await import(`${root}/reply.ts`) };
const app = { ...await import(`${root}/app.ts`) };
const storeModule = { ...await import(`${root}/store/store.ts`) };
const { routes: contracts } = await import(`${root}/contracts/index.ts`);

let lastStore: { path: string } | undefined;
class RealTimeStore extends storeModule.Store {
  constructor(path: string, options: Record<string, unknown> = {}) {
    super(path, { ...options, clock: undefined });
    lastStore = this as unknown as { path: string };
  }
}

const running = new Set<Bun.Subprocess>();
const freePort = () => new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
});

type Contract = { key: string; pattern: RegExp; response: unknown; variants?: Record<string, { response: unknown }> };
const known: Contract[] = [...contracts as Map<string, Contract>].map(([key, e]) => ({
  key, response: e.response, variants: e.variants, pattern: new RegExp(`^${key.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`),
})).toSorted((a, b) => a.key.split("{").length - b.key.split("{").length);

async function checkContract(request: Request, response: Response) {
  const url = new URL(request.url);
  const contract = known.find((c) => c.pattern.test(`${request.method} ${url.pathname}`));
  if (!contract) return;
  note(`request\t${contract.key}\t${response.status}`);
  if (!response.ok) return;
  const variant = Object.entries(contract.variants ?? {}).find(([filter]) => { const [k, v] = filter.split("="); return url.searchParams.get(k!) === v; });
  const schema = (variant?.[1].response ?? contract.response) as { safeParse?: (v: unknown) => { success: boolean; error?: Error } };
  if (typeof schema?.safeParse !== "function") return;
  const checked = schema.safeParse(await response.clone().json());
  note(`contract\t${contract.key}\t${checked.success ? "ok" : "invalid"}`);
  if (!checked.success) throw new Error(`Blood's ${contract.key} reply breaks its contract: ${checked.error?.message}`);
}

/** Starts one server per Portal on its first request. */
function bloodHandler(origin: string, data: string, home: string, hex: string[] = []) {
  let ready: Promise<{ port: number; proc: Bun.Subprocess }> | undefined;
  const start = async () => {
    const port = await freePort();
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin", HOME: home, NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(home, "state.db"), NAKO_BLOOD_PORTAL_DB: join(data, "portal.db"),
      NAKO_BLOOD_ORIGIN: origin, NAKO_BLOOD_TOKEN: crypto.randomUUID(), NAKO_BLOOD_MODEL_URL: "http://127.0.0.1:9/v1", NAKO_BLOOD_MODEL: "none",
      ...(hex.length ? { NAKO_BLOOD_HEX: hex.join(" ") } : {}),
    };
    const proc = Bun.spawn([binary!], { env, cwd: home, stdout: "ignore", stderr: "pipe" });
    running.add(proc);
    for (let n = 0; n < 400 && proc.exitCode === null; n++) {
      try { await send(`http://127.0.0.1:${port}/api/health`); return { port, proc }; } catch { await Bun.sleep(10); }
    }
    proc.kill();
    throw new Error(`Blood didn't start: ${await new Response(proc.stderr as ReadableStream).text()}`);
  };
  const handler = async (request: Request) => {
    const { port } = await (ready ??= start());
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    if (!headers.has("Host")) headers.set("Host", url.host);
    const body = request.body ? await request.clone().arrayBuffer() : undefined;
    const response = await send(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: "manual" });
    await checkContract(request, response);
    return response;
  };
  const stop = async () => { if (!ready) return; const { proc } = await ready.catch(() => ({ proc: undefined })); proc?.kill(); await proc?.exited; if (proc) running.delete(proc); ready = undefined; };
  return { handler, stop };
}

mock.module(`${root}/store/store.ts`, () => ({ ...storeModule, Store: RealTimeStore }));
mock.module(`${root}/reply.ts`, () => ({
  ...reply,
  portal: (origin: { origin: string }) => {
    if (!lastStore) throw new Error("The test made no Store, so Blood has no folder to run on");
    const dir = dirname(lastStore.path);
    return bloodHandler(origin.origin, dir, dir).handler;
  },
}));
mock.module(`${root}/app.ts`, () => ({
  ...app,
  createPortal: (config: { origin: string; data: string; home?: string; hexCommand?: string[] }, store: unknown, options: unknown) => {
    const original = app.createPortal(config, store, options);
    const blood = bloodHandler(config.origin, config.data, config.home || dirname(config.data), config.hexCommand);
    return Object.assign(Object.create(original), {
      handler: blood.handler, hub: original.hub,
      dictation: new Proxy(original.dictation, { get: (target, key) => key === "close" ? async () => { await blood.stop(); await target.close(); } : typeof target[key] === "function" ? target[key].bind(target) : target[key] }),
      close: () => { void blood.stop(); original.close(); },
    });
  },
}));

afterEach(async () => {
  const all = [...running];
  running.clear();
  for (const proc of all) proc.kill();
  await Promise.all(all.map((proc) => proc.exited));
});
