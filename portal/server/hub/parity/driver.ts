/** Runs one scripted scenario against a link host (link_host.py or link_host.ts) and returns its
 * transcript: one line per step, as text, so the Python and Bun transcripts compare as strings.
 *
 * The fake agents are raw WebSockets driven by the script: they send frames byte for byte as
 * written, and record every frame the server sends them and how their socket closed. */
import { setTimeout as sleep } from "node:timers/promises";

export const TOKEN = "parity-token";
export const CODE = "parity-code";
/** How long a step waits for both servers to settle before the next one reads anything. */
const SETTLE_MS = 120;

export type Step =
  | { http: Record<string, string>; token?: string | null; headers?: Record<string, string>; method?: string }
  | { dial: string; query: Record<string, string>; token?: string }
  | { send: string; text: string }
  /** Answer the newest call this agent received with this frame (its `id` is filled in). */
  | { answer: string; frame: Record<string, unknown> }
  | { recv: string }
  | { close: string }
  | { wait: number }
  | { host: Record<string, unknown> };

export type Scenario = { name: string; steps: Step[] };

type Agent = { ws: WebSocket; frames: string[]; calls: string[]; closed: string | null };

/** One running host process: commands in on stdin, one JSON answer per line out. */
export class Host {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly #lines: string[] = [];
  #waiters: Array<() => void> = [];
  port = 0;

  constructor(argv: string[]) {
    this.proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void this.#read();
  }

  async #read() {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk);
      let at: number;
      while ((at = buffered.indexOf("\n")) >= 0) {
        this.#lines.push(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        for (const wake of this.#waiters.splice(0)) wake();
      }
    }
    for (const wake of this.#waiters.splice(0)) wake();
  }

  async line(): Promise<string> {
    const deadline = Date.now() + 20_000;
    while (!this.#lines.length) {
      if (Date.now() > deadline || this.proc.exitCode !== null) {
        const err = await new Response(this.proc.stderr as ReadableStream).text();
        throw new Error(`host gave no answer:\n${err}`);
      }
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
    return this.#lines.shift()!;
  }

  async start() {
    this.port = JSON.parse(await this.line()).port;
    return this;
  }

  async command(command: Record<string, unknown>) {
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(`${JSON.stringify(command)}\n`);
    await stdin.flush();
    return this.line();
  }

  async stop() {
    (this.proc.stdin as import("bun").FileSink).end();
    await Promise.race([this.proc.exited, sleep(3000)]);
    this.proc.kill();
  }
}

const BunWebSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;

/** A host's answer, re-serialized so the two hosts' JSON layout doesn't count, with its work dir named alike. */
const answer = (text: string, work: string) => JSON.stringify(JSON.parse(text)).replaceAll(work, "<work>");

export async function runScenario(host: Host, scenario: Scenario, work: string): Promise<string[]> {
  const base = `127.0.0.1:${host.port}`;
  const agents = new Map<string, Agent>();
  const out: string[] = [];
  const auth = (token: string | null | undefined): Record<string, string> => (token === null ? {} : { Authorization: `Bearer ${token ?? TOKEN}` });
  for (const [i, step] of scenario.steps.entries()) {
    const at = `${i} ${Object.keys(step)[0]}`;
    if ("http" in step) {
      const response = await fetch(`http://${base}/gateway?${new URLSearchParams(step.http)}`, { method: step.method ?? "GET", headers: { ...auth(step.token), ...step.headers } });
      out.push(`${at} ${response.status} ${response.headers.get("Content-Type")} ${JSON.stringify(await response.text())}`);
    } else if ("dial" in step) {
      const agent: Agent = { ws: new BunWebSocket(`ws://${base}/gateway?${new URLSearchParams(step.query)}`, { headers: auth(step.token) }), frames: [], calls: [], closed: null };
      agent.ws.addEventListener("message", (event) => {
        const text = String(event.data);
        agent.frames.push(text);
        if (text.includes('"call": ')) agent.calls.push(text);
      });
      agent.ws.addEventListener("close", (event) => (agent.closed = `closed ${event.code}`));
      await new Promise<void>((resolve) => {
        agent.ws.addEventListener("open", () => resolve());
        agent.ws.addEventListener("close", () => resolve());
      });
      agents.set(step.dial, agent);
      out.push(`${at} ${agent.closed ?? "open"}`);
    } else if ("send" in step) {
      agents.get(step.send)!.ws.send(step.text);
      out.push(`${at} sent`);
    } else if ("answer" in step) {
      const agent = agents.get(step.answer)!;
      const call = JSON.parse(agent.calls.at(-1)!);
      agent.ws.send(JSON.stringify({ id: call.id, ...step.frame }));
      out.push(`${at} answered ${call.call}`);
    } else if ("recv" in step) {
      const agent = agents.get(step.recv)!;
      out.push(`${at} ${JSON.stringify(agent.frames.splice(0))} ${agent.closed ?? "open"}`);
    } else if ("close" in step) {
      agents.get(step.close)!.ws.close(1000);
      out.push(`${at} closing`);
    } else if ("wait" in step) {
      await sleep(step.wait);
      out.push(`${at}`);
    } else {
      out.push(`${at} ${answer(await host.command(step.host), work)}`);
    }
    await sleep(SETTLE_MS);
    if (!("host" in step && step.host.op === "log")) out.push(`  log ${JSON.parse(await host.command({ op: "log" })).log.map((e: unknown) => JSON.stringify(e)).join(" | ")}`);
  }
  for (const agent of agents.values()) agent.ws.close();
  return out;
}
