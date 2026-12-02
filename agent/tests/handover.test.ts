import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { ServerWebSocket } from "bun";
import { Database } from "bun:sqlite";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(50);
  }
}

const sse = (events: unknown[]) => new Response(events.map((d) => `event: ${(d as { type: string }).type}\ndata: ${JSON.stringify(d)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });
const usage = { type: "message_start", message: { usage: { input_tokens: 10 } } };
const end = (reason: string) => [{ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 5 } }, { type: "message_stop" }];

type Block = { type: string; text?: string; content?: unknown };

/** A fake Anthropic API: "gate X" runs a command that waits for X.release; once it has the result, it answers with it and every steer it saw. */
function fakeModel(root: string) {
  let calls = 0;
  return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { content: string | Block[] }[] };
    const blocks = body.messages.flatMap((m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content));
    const steers = blocks.filter((b) => b.type === "text" && b.text?.includes("steer-")).map((b) => /steer-\w+/.exec(b.text!)![0]);
    const result = blocks.findLast((b) => b.type === "tool_result");
    if (result) {
      return sse([usage, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `saw ${JSON.stringify(result.content)} steers=${steers.join(",")}` } },
        { type: "content_block_stop", index: 0 }, ...end("end_turn")]);
    }
    const name = blocks.map((b) => /gate (\w+)/.exec(b.text ?? "")?.[1]).findLast(Boolean);
    const command = name
      ? `touch ${root}/${name}.started; while [ ! -f ${root}/${name}.release ]; do sleep 0.05; done; echo ${name}-done-on-$PPID`
      : "systemd-notify STOPPING=1 2>/dev/null; echo quick-done-on-$PPID";
    return sse([usage, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${++calls}`, name: "terminal" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command }) } },
      { type: "content_block_stop", index: 0 }, ...end("tool_use")]);
  } });
}

/** A stand-in for the portal server's /gateway endpoint: it keeps the newest link and closes the older one, like link.py. */
class FakePortal {
  readonly hub: Array<{ call: string; args: unknown[] }> = [];
  readonly server: ReturnType<typeof Bun.serve<undefined>>;
  #socket: ServerWebSocket<undefined> | null = null;
  #pending = new Map<string, (frame: { result?: unknown; error?: string }) => void>();
  #next = 0;

  constructor() {
    this.server = Bun.serve<undefined>({ hostname: "127.0.0.1", port: 0,
      fetch: (req, server) => (server.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open: (ws) => { const old = this.#socket; this.#socket = ws; old?.close(); },
        message: (ws, data) => {
          const frame = JSON.parse(String(data)) as { id: string; call?: string; args?: unknown[]; result?: unknown; error?: string };
          if (frame.call) {
            this.hub.push({ call: frame.call, args: frame.args ?? [] });
            ws.send(JSON.stringify({ id: frame.id, result: null }));
          } else this.#pending.get(frame.id)?.(frame);
        },
        close: (ws) => { if (this.#socket === ws) this.#socket = null; },
      } });
  }

  async call(call: string, ...args: unknown[]): Promise<unknown> {
    await until(() => this.#socket !== null);
    const id = `hub-${++this.#next}`;
    const frame = await new Promise<{ result?: unknown; error?: string }>((done) => {
      this.#pending.set(id, done);
      this.#socket!.send(JSON.stringify({ id, call, args }));
    });
    if (frame.error !== undefined) throw new Error(frame.error);
    return frame.result;
  }

  replies(chat: string): string[] {
    return this.hub.filter((c) => c.call === "outgoing" && c.args[0] === chat).map((c) => String(c.args[2]));
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-handover-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const portalDir = join(root, "portal");
  mkdirSync(home);
  mkdirSync(portalDir);
  const model = fakeModel(root);
  const portal = new FakePortal();
  cleanups.push(() => { model.stop(true); portal.server.stop(true); });
  writeFileSync(join(home, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  writeFileSync(join(home, "config.yaml"), `model:\n  provider: anthropic\n  default: claude-sonnet-5-5\n  base_url: ${model.url.origin}\n`);
  writeFileSync(join(portalDir, "local-url"), `http://127.0.0.1:${portal.server.port}\n`);
  writeFileSync(join(portalDir, "local-token"), "token\n");
  const source = resolvePath(import.meta.dir, "..");
  const release = (version: string) => {
    const agent = join(root, "releases", version, "agent");
    mkdirSync(agent, { recursive: true });
    for (const dir of ["src", "bin"]) cpSync(join(source, dir), join(agent, dir), { recursive: true });
    cpSync(join(source, "package.json"), join(agent, "package.json"));
    symlinkSync(join(source, "node_modules"), join(agent, "node_modules"), "dir");
    writeFileSync(join(root, "releases", version, "VERSION"), version);
    return agent;
  };
  // Outside a service manager, so a handover runs in place the way it does under the systemd unit.
  const env: Record<string, string | undefined> = { ...process.env, NAKO_BUN_HOME: home, NAKO_DRAIN_TIMEOUT_S: "30" };
  delete env.INVOCATION_ID;
  delete env.NOTIFY_SOCKET;
  // Never hand a test gateway the live chat platform logins from the shell that runs the tests.
  for (const key of Object.keys(env)) if (/^(SLACK|DISCORD)_/.test(key)) delete env[key];
  const serve = (agent: string): ChildProcess => {
    const child = spawn(process.execPath, [join(agent, "bin", "nako-bun.ts"), "serve", "--port", "0", "--portal-dir", portalDir, "--no-mcp"],
      { env, stdio: "ignore" });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    return child;
  };
  const handoff = (agent: string) => new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn(process.execPath, [join(agent, "bin", "nako-bun.ts"), "handoff"], { env });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.once("close", (code) => done({ code, out }));
  });
  // The process launchers find: the one serving now.
  const newest = () => Number(/gateway-(\d+)\.sock/.exec(readFileSync(join(home, "gateway-control.json"), "utf8"))?.[1]);
  // A handover starts the release that takes over itself, so the test has no child handle to kill.
  cleanups.push(() => {
    if (!existsSync(join(home, "gateway-control.json"))) return;
    const pid = newest();
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  return { root, home, portal, release, serve, handoff, newest };
}

test("a handover keeps a running turn on the old release, relays its steering there, and new chats run on the new one", async () => {
  const { root, home, portal, release, serve, handoff, newest } = setup();
  const first = serve(release("1.0"));
  await until(() => portal.hub.some((c) => c.call === "release_queued"));
  await portal.call("inbound", "chat-long", "gate long", [], "m1");
  await until(() => existsSync(join(root, "long.started")));

  const handed = await handoff(release("2.0"));
  expect(handed.code).toBe(0);
  const second = newest();
  expect(second).not.toBe(first.pid);
  expect(await portal.call("restart_work")).toMatchObject({ instance: String(second), work: [{ title: "chat-long", status: "Finishing on 1.0" }] });

  // The steer reaches the new release, which hands it to the turn still running on the old one.
  expect(await portal.call("inbound", "chat-long", "steer-alpha", [], "m2")).toMatchObject({ delivery: "queued" });
  expect(await portal.call("inbound", "chat-fresh", "hello", [], "m3")).toMatchObject({ delivery: "started" });
  await until(() => portal.replies("chat-fresh").length > 0);
  expect(portal.replies("chat-fresh")[0]).toContain(`quick-done-on-${second}`);

  writeFileSync(join(root, "long.release"), "");
  await until(() => portal.replies("chat-long").length > 0);
  expect(portal.replies("chat-long")[0]).toContain(`long-done-on-${first.pid}`);
  expect(portal.replies("chat-long")[0]).toContain("steers=steer-alpha");
  // With nothing left to run, the old release exits and drops out of the version popover.
  await until(() => !alive(first.pid!));
  expect(await portal.call("restart_work")).toMatchObject({ work: [] });
  expect(alive(second)).toBe(true);

  const db = new Database(join(home, "state.db"), { readonly: true });
  cleanups.push(() => db.close());
  const replies = db.query("select s.chat_id as chat, count(*) as n from messages m join sessions s on s.id = m.session_id where m.role = 'assistant' and m.finish_reason = 'end_turn' group by s.chat_id order by s.chat_id").all();
  expect(replies).toEqual([{ chat: "chat-fresh", n: 1 }, { chat: "chat-long", n: 1 }]);
}, 60_000);

test("a release that fails after taking over gives ingress back to the one still serving", async () => {
  const { portal, release, serve, handoff, newest } = setup();
  const first = serve(release("1.0"));
  await until(() => portal.hub.some((c) => c.call === "release_queued"));
  const broken = release("bad");
  const handover = join(broken, "src", "gateway", "handover.ts");
  const text = await Bun.file(handover).text();
  await Bun.write(handover, text.replace("    this.#options.publish();\n    if (notifySocket)", "    throw new Error(\"broken release\");\n    if (notifySocket)"));

  const handed = await handoff(broken);
  expect(handed.code).toBe(1);
  expect(handed.out).toContain("exited");
  expect(newest()).toBe(first.pid!);
  expect(await portal.call("inbound", "chat-after", "hello", [], "m1")).toMatchObject({ delivery: "started" });
  await until(() => portal.replies("chat-after").length > 0);
  expect(portal.replies("chat-after")[0]).toContain(`quick-done-on-${first.pid}`);
}, 60_000);

test("a command a chat runs can't tell the service manager to stop Nako", async () => {
  const { root, home, portal, release } = setup();
  // Stands in for systemd's notify socket: it records every message that reaches it.
  const socket = join(root, "notify.sock");
  const listener = spawn("python3", ["-I", "-c", [
    "import socket, sys",
    "s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); s.bind(sys.argv[1])",
    "open(sys.argv[1] + '.ready', 'w').close()",
    "while True:",
    "  data = s.recv(4096)",
    "  open(sys.argv[1] + '.got', 'ab').write(data + b'\\n')",
  ].join("\n"), socket]);
  cleanups.push(() => { listener.kill("SIGKILL"); });
  await until(() => existsSync(`${socket}.ready`));
  const agent = release("1.0");
  const env: Record<string, string | undefined> = { ...process.env, NAKO_BUN_HOME: home, NOTIFY_SOCKET: socket };
  delete env.INVOCATION_ID;
  for (const key of Object.keys(env)) if (/^(SLACK|DISCORD)_/.test(key)) delete env[key];
  const child = spawn(process.execPath, [join(agent, "bin", "nako-bun.ts"), "serve", "--port", "0", "--portal-dir", join(root, "portal"), "--no-mcp"],
    { env, stdio: "ignore" });
  cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  await until(() => portal.hub.some((c) => c.call === "release_queued"));

  // The chat's command reports STOPPING=1, the way a test Postgres does when it shuts down.
  await portal.call("inbound", "chat-db", "hello", [], "m1");
  await until(() => portal.replies("chat-db").length > 0);
  expect(portal.replies("chat-db")[0]).toContain("quick-done-on-");
  expect(existsSync(`${socket}.got`)).toBe(false);
}, 60_000);
