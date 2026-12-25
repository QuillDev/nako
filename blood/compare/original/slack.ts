/**
 * Runs develop's slack-channels.test.ts against a built Blood server, without editing it. run.ts preloads it for that file.
 * The test keeps its own fake Slack, model, settings and database. Only the Slack connection is swapped: Blood opens it on the same
 * home, so Blood routes the messages, runs the turns and posts the answers. Its Slack and model calls pass through here to the test's fakes.
 * A test that replaces `facade.runTurn` puts its own code in place of the turn, which can't reach Blood.
 * `resumePaused` starts Blood again. The ids it returns are read from the database here, and Blood does the resuming.
 */
import "../offline.ts";
import { afterEach, mock } from "bun:test";
import { appendFileSync, existsSync, openSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const binary = process.env.NAKO_BLOOD_SERVER;
if (!binary || !existsSync(binary)) throw new Error("Set NAKO_BLOOD_SERVER to a built Blood server");
const report = process.env.NAKO_BLOOD_REPORT;
const note = (line: string) => { if (report) appendFileSync(report, `${line}\n`); };
const send = globalThis.fetch.bind(globalThis);
const load = async (path: string) => ({ ...await import(join(root, path)) });
const database = await load("agent/src/db/database.ts"), facade = await load("portal/server/gateway/facade.ts");
const transport = await load("portal/server/gateway/modules/slack/transport.ts"), { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

const freePort = () => new Promise<number>(done => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); }); });
const UPSTREAM: Record<string, string> = { "openai": "https://api.openai.com/v1", "openai-codex": "https://chatgpt.com/backend-api/codex", "openrouter": "https://openrouter.ai/api/v1" };

const QUIET = 200;

/** One home and the Blood server on it. */
class World {
  proc?: Bun.Subprocess; proxy?: ReturnType<typeof Bun.serve>; port = 0; token = crypto.randomUUID();
  api = ""; model: any; presets: any = []; calls = 0; touched = 0; idleSince = 0; polling = false;
  constructor(readonly home: string) {}
  /** True until Blood has had no work and made no call to Slack or a model for QUIET ms. Its work list leaves out a reply that is being posted. */
  get busy() { return !!this.proc && (this.calls > 0 || this.idleSince <= this.touched); }
  touch() { this.touched = performance.now(); this.idleSince = 0; }
  async start(runtime: any, api: string) {
    this.api = api;
    appendFileSync(join(this.home, ".env"), "\nSLACK_BOT_TOKEN=test\nSLACK_APP_TOKEN=test\n");
    await runtime.store.setKv("portal:model_presets", JSON.stringify(await this.presets()));
    this.proxy ??= Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: request => this.pass(request) });
    await this.run();
  }
  /** Another process can take the free port before Blood does. Blood then stops at once, and gets another one. */
  async run() {
    for (let n = 0; n < 5; n++) if (await this.launch()) return;
    throw new Error("Blood did not start");
  }
  async launch() {
    this.port = await freePort(); this.touch();
    const base = `http://127.0.0.1:${this.proxy!.port}`, log = openSync(join(tmpdir(), "nako-blood-slack.log"), "a");
    const proc = this.proc = Bun.spawn([binary!], { cwd: this.home, stdout: log, stderr: log, env: {
      PATH: "/usr/bin:/bin", HOME: this.home, NAKO_BLOOD_BACKGROUND: "1", NAKO_DRAIN_TIMEOUT_S: "5", NAKO_BLOOD_PORT: String(this.port), NAKO_BLOOD_DB: join(this.home, "nako.db"),
      NAKO_BLOOD_TOKEN: this.token, NAKO_BLOOD_PROVIDER_PROXY: base, NAKO_BLOOD_SLACK_API: `${base}/slack`,
      // Only turns on the list of running work, which poll() reads. Nothing here asks for a restart.
      NAKO_BLOOD_RESTART: "/usr/bin/true",
    } });
    void proc.exited.then(() => { if (this.proc === proc) this.proc = undefined; });
    for (let n = 0; n < 1000 && proc.exitCode === null; n++) {
      const up = await send(`http://127.0.0.1:${this.port}/api/gateway/restart`, { headers: { authorization: `Bearer ${this.token}` } }).then(async r => { await r.arrayBuffer(); return r.ok; }).catch(() => false);
      if (up && proc.exitCode === null) { void this.poll(); return true; }
      await Bun.sleep(10);
    }
    proc.kill("SIGKILL"); await proc.exited;
    return false;
  }
  async pass(request: Request) {
    const url = new URL(request.url), [, first, ...rest] = url.pathname.split("/"), body = await request.arrayBuffer();
    this.calls++; this.touch();
    try {
      const headers = new Headers(request.headers); headers.delete("host");
      const target = first === "slack" ? `${this.api}/${rest.join("/")}` : `${UPSTREAM[first!]}/${rest.join("/")}`;
      const init = { method: request.method, headers, body: first === "slack" ? body : new TextDecoder().decode(body) };
      const answer = await (first === "slack" ? send(target, init) : this.model(target, init)) as Response;
      const bytes = await answer.arrayBuffer();
      note(`request\t${first} ${rest.join("/")}\t${answer.status}`);
      return new Response(bytes, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
    } catch (error) { note(`fault\t${first} ${rest.join("/")}\t${error}`); return new Response(null, { status: 502 }); }
    finally { this.calls--; this.touch(); }
  }
  async poll() {
    if (this.polling) return; this.polling = true;
    for (let quiet = 0; this.proc; await Bun.sleep(10)) {
      const asked = performance.now();
      const idle = await send(`http://127.0.0.1:${this.port}/api/gateway/restart`, { headers: { authorization: `Bearer ${this.token}` } }).then(async r => { const v = await r.json() as any; if (!Array.isArray(v.work)) throw new Error(`no work list: ${JSON.stringify(v)}`); return v.work.length === 0; }).catch(e => { if (String(e).includes("no work list")) note(`fault\t${e}`); return false; });
      if (!idle || asked <= this.touched) quiet = 0; else quiet ||= asked;
      this.idleSince = quiet && asked - quiet >= QUIET ? asked : 0;
    }
    this.polling = false;
  }
  async end() { const { proc } = this; if (!proc) return; proc.kill("SIGTERM"); await proc.exited; }
  /** The TypeScript's turns go on after its connection stops, so Blood gets the time to finish too. */
  async finish() { for (let n = 0; n < 250 && this.busy; n++) await Bun.sleep(10); await this.end(); await this.proxy?.stop(true); }
}
/** The runtime whose facade was made last. Every test makes its facade right before its connection. */
let latest: any;
const worlds = new Map<string, World>();
const worldOf = (home: string) => { let w = worlds.get(home); if (!w) worlds.set(home, w = new World(home)); return w; };

mock.module(join(root, "agent/src/db/database.ts"), () => ({ ...database, openDatabase: (path: string, ...more: unknown[]) => {
  if (path !== ":memory:") return database.openDatabase(path, ...more);
  // The test just made its home. Blood needs the database to be a file there.
  const homes = readdirSync(tmpdir()).filter(n => n.startsWith("nako-slack-channels-")).map(n => join(tmpdir(), n)).filter(d => !existsSync(join(d, "nako.db")));
  const home = homes.toSorted((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!home) throw new Error("The test made no home for Blood to run on");
  return database.openDatabase(join(home, "nako.db"), ...more);
} }));
mock.module(join(root, "portal/server/gateway/facade.ts"), () => ({ ...facade, createAgentFacade: (runtime: any, options: any) => {
  latest = runtime;
  const world = worldOf(runtime.rootHome); world.model = options.fetch; world.presets = options.portalApiCall;
  return facade.createAgentFacade(runtime, options);
} }));
mock.module(join(root, "portal/server/gateway/modules/slack/transport.ts"), () => ({ ...transport, SlackTransport: class extends transport.SlackTransport {
  #world: World; #runtime: any; #api: string;
  constructor(host: any, options: any) { super(host, options); this.#runtime = latest; this.#world = worldOf(latest.rootHome); this.#api = options.apiUrl; }
  async start() { await this.#world.start(this.#runtime, this.#api); }
  stop() { void this.#world.finish(); }
} }));
Object.defineProperty(NakoRuntime.prototype, "busy", { get() { return worlds.get(this.rootHome)?.busy ?? false; } });
NakoRuntime.prototype.drain = async function () { await worlds.get(this.rootHome)!.end(); return { paused: 0, forced: 0 }; };
NakoRuntime.prototype.resumePaused = async function () { const ids = (await this.store.kvWithPrefix("resume_turn:")).map((r: any) => r.key.slice("resume_turn:".length)); await worlds.get(this.rootHome)!.run(); return ids; };

afterEach(async () => { for (const w of worlds.values()) { w.proc?.kill("SIGKILL"); await w.proc?.exited; await w.proxy?.stop(true); } worlds.clear(); });
