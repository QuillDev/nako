/** The Bun GatewayLink, served for the link parity check: the twin of link_host.py, same commands
 * on stdin, same answers on stdout, so link.test.ts drives both with one script and compares.
 *
 *     bun link_host.ts <workdir>
 */
import { join } from "node:path";
import { LinkConnectionError, ValueError } from "../../../../agent/src/transports/portal-peer.ts";
import { PyValueError } from "../../pyjson.ts";
import { pyJson } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { GATEWAY_PATH, GatewayLink, badToken, localTokenOk, type GatewaySocket, type LinkHub } from "../link.ts";

const TOKEN = "parity-token";
const CODE = "parity-code";
const CALL_TIMEOUT_MS = 400;
const MAX_FRAME = 4096;

// The link logs as the server would; stdout carries only answers.
console.info = console.error;
const work = process.argv[2]!;
const log: unknown[][] = [];
let next = 0;

/** Python's exception names, for the errors a call can end in. */
function errorName(error: unknown) {
  if (error instanceof ValueError || error instanceof PyValueError) return "ValueError";
  if (error instanceof LinkConnectionError) return "ConnectionError";
  if (error instanceof Error && error.name === "TimeoutError") return "TimeoutError";
  return "RuntimeError";
}

const hub = {
  hermesBuild: null,
  inboxes: "listed",
  connected: null as unknown as boolean,
  backend: null,
  async broadcast(frame: Record<string, unknown>) {
    log.push(["broadcast", pyJson(frame)]);
  },
} as unknown as LinkHub;
const camel = (name: string) => name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
for (const name of ["turn_started", "turn_finished", "outgoing", "ask", "tool", "message_steered", "sync_turns", "secrets_changed", "providers_changed", "mcp_changed"] as const) {
  (hub as unknown as Record<string, unknown>)[camel(name)] = async (...args: unknown[]) => {
    log.push(["hub", name, pyJson(args)]);
    if (name === "turn_started" && args[0] === "fail-value") throw new ValueError("No such chat");
    if (name === "turn_started" && args[0] === "fail-connection") throw new LinkConnectionError("gone");
    if (name === "turn_started" && args[0] === "fail-other") throw new Error("broke");
    return name === "tool" ? new Map<string, unknown>([["seen", name], ["args", args]]) : null;
  };
}

const store = new Store(join(work, "portal", "portal.db"));
const link = new GatewayLink(CODE, {
  store,
  defaultHome: join(work, "home"),
  onChange: (connected) => void log.push(["on_change", connected, hub.inboxes]),
  onStale: () => void log.push(["on_stale"]),
  callTimeoutMs: CALL_TIMEOUT_MS,
  maxFrame: MAX_FRAME,
  newId: () => `id${++next}`,
});
link.serve(hub);

const offline = {
  thread: (...args: unknown[]) => new Map<string, unknown>([["offline", "thread"], ["args", args]]),
  chat_of: () => "chat-from-disk",
  title_of: () => null,
  search_sessions: () => [new Map([["id", "s1"]])],
};

const server = Bun.serve<GatewaySocket>({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, srv) {
    if (!localTokenOk(request, TOKEN)) return badToken();
    const path = new URL(request.url).pathname;
    if (path === GATEWAY_PATH && (request.method === "GET" || request.method === "HEAD")) return link.handle(request, srv);
    return new Response("404: Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  },
  websocket: link.websocket,
});
console.log(JSON.stringify({ port: server.port }));

const calls = new Map<string, Promise<unknown>>();
async function outcome(task: Promise<unknown>) {
  try {
    return { result: pyJson(await task) };
  } catch (error) {
    return { error: [errorName(error), error instanceof Error ? error.message : String(error)] };
  }
}

type Command = { op: string; tag?: string; method?: string; args?: unknown[]; name?: string; on?: boolean };
async function run(command: Command): Promise<unknown> {
  switch (command.op) {
    case "call": {
      const args = command.args ?? [];
      const task = command.method === "inbound"
        ? link.inbound(args[0], args[1], (args[2] as Array<Record<string, string>>).map((f) => new Map<string, unknown>([...Object.entries(f), ["data", new TextEncoder().encode(f.data)]])), ...args.slice(3))
        : link.call(command.method!, ...args);
      task.catch(() => {});
      calls.set(command.tag!, task);
      return {};
    }
    case "await": {
      const task = calls.get(command.tag!)!;
      calls.delete(command.tag!);
      return outcome(task);
    }
    case "set_active":
      return outcome(link.setActiveBackend(command.name));
    case "offline":
      link.offline = command.on ? offline : null;
      return {};
    case "state":
      return {
        state: pyJson(link.backendState()),
        connected: link.connected,
        routed: link.routed,
        active_home: String(link.activeHome),
        hermes_build: pyJson(hub.hermesBuild),
        saved: pyJson(store.meta("backend", null)),
      };
    case "log":
      return { log: log.splice(0) };
    default:
      return { error: ["unknown op", command.op] };
  }
}

let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk);
  let at: number;
  while ((at = buffered.indexOf("\n")) >= 0) {
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    if (line.trim()) console.log(JSON.stringify(await run(JSON.parse(line))));
  }
}
server.stop(true);
