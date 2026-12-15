import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { accountSettings } from "../../../../agent/src/providers/accounts.ts";
import { AuthLoader } from "../../../../agent/src/providers/auth.ts";
import { ProviderSignIns } from "../../../../agent/src/providers/signin.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { type AgentRuntimeFacade, createStubFacade, NakoRuntime } from "../runtime.ts";
import { PortalLink } from "../transports/portal-link.ts";

type Frame = { id?: string; call?: string; args?: unknown[]; result?: unknown; error?: string; type?: string };

/** A stand-in for the portal server's /gateway endpoint and its hub. */
class MockPortal {
  readonly handshakes: Array<{ url: URL; auth: string | null }> = [];
  readonly hubCalls: Array<{ call: string; args: unknown[] }> = [];
  readonly server: ReturnType<typeof Bun.serve<undefined>>;
  #socket: ServerWebSocket<undefined> | null = null;
  #pending = new Map<string, (frame: Frame) => void>();
  #waiters: Array<{ match: (c: { call: string; args: unknown[] }) => boolean; done: () => void }> = [];
  #next = 0;

  constructor() {
    this.server = Bun.serve<undefined>({
      port: 0,
      fetch: (req, server) => {
        const url = new URL(req.url);
        if (url.pathname !== "/gateway") return new Response("not found", { status: 404 });
        this.handshakes.push({ url, auth: req.headers.get("authorization") });
        return server.upgrade(req, { data: undefined }) ? undefined : new Response("no upgrade", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.#socket = ws;
        },
        message: (ws, data) => {
          const frame = JSON.parse(String(data)) as Frame;
          if (frame.call) {
            const entry = { call: frame.call, args: frame.args ?? [] };
            this.hubCalls.push(entry);
            ws.send(JSON.stringify({ id: frame.id, result: null }));
            for (const waiter of this.#waiters.filter((w) => w.match(entry))) {
              this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
              waiter.done();
            }
            return;
          }
          this.#pending.get(String(frame.id))?.(frame);
        },
        close: (ws) => {
          if (this.#socket === ws) this.#socket = null;
        },
      },
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** The hub calling the gateway's backend: resolves to the reply frame. */
  call(call: string, ...args: unknown[]): Promise<Frame> {
    const id = `hub-${++this.#next}`;
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      this.#socket!.send(JSON.stringify({ id, call, args }));
    });
  }

  async result(call: string, ...args: unknown[]): Promise<unknown> {
    const frame = await this.call(call, ...args);
    if (frame.error !== undefined) throw new Error(`${call} failed: ${frame.error} (${frame.type})`);
    return frame.result;
  }

  waitFor(match: (c: { call: string; args: unknown[] }) => boolean): Promise<void> {
    if (this.hubCalls.some(match)) return Promise.resolve();
    return new Promise((done) => this.#waiters.push({ match, done }));
  }

  dropConnection(): void {
    this.#socket?.close();
  }

  stop(): void {
    this.server.stop(true);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function echoFacade(): AgentRuntimeFacade {
  return {
    ...createStubFacade(),
    runTurn: (request, callbacks) => {
      callbacks.tool({ callId: "call-1", name: "terminal", context: "ls", state: "running" });
      callbacks.tool({ callId: "call-1", name: "terminal", context: "ls", state: "done" });
      const files = request.attachments.length;
      const text = `echo: ${request.text} (${files} file${files === 1 ? "" : "s"})`;
      // Streams only the start; the runtime sends the finished reply itself.
      callbacks.text("echo:");
      return Promise.resolve({ text, outcome: "success" });
    },
  };
}

async function setup(facade: AgentRuntimeFacade = echoFacade()) {
  const root = mkdtempSync(join(tmpdir(), "nako-portal-link-"));
  mkdirSync(join(root, "profiles", "personal"), { recursive: true });
  const portalDir = join(root, "nako-portal");
  mkdirSync(portalDir, { recursive: true });
  const portal = new MockPortal();
  writeFileSync(join(portalDir, "local-url"), `${portal.baseUrl}\n`);
  writeFileSync(join(portalDir, "local-token"), "tok-123\n");
  writeFileSync(join(portalDir, "server.json"), JSON.stringify({ code: "abc123", port: 1 }));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade });
  const link = new PortalLink(runtime, { portalDir, retryMs: 20, maxRetryMs: 50 });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => runtime.close());
  cleanups.push(() => portal.stop());
  cleanups.push(() => link.stop());
  link.start();
  await link.waitConnected();
  return { portal, runtime, link };
}

describe("PortalLink", () => {
  test("dials /gateway as the bun backend with the server's code and token", async () => {
    const { portal } = await setup();
    const { url, auth } = portal.handshakes[0]!;
    expect(url.pathname).toBe("/gateway");
    expect(url.searchParams.get("backend")).toBe("bun");
    expect(url.searchParams.get("code")).toBe("abc123");
    expect(auth).toBe("Bearer tok-123");
  });

  test("runs a portal thread end to end: new thread, inbound turn, hub calls, transcript", async () => {
    const { portal } = await setup();

    expect(await portal.result("profiles")).toEqual({ profile: "default", profiles: ["default", "personal"] });

    const session = (await portal.result("new_thread", "chat-1", "First thread")) as string;
    const listed = (await portal.result("sessions")) as Array<{ id: string; chat_id: string; title: string }>;
    expect(listed.find((r) => r.id === session)).toMatchObject({ chat_id: "chat-1", title: "First thread" });
    expect(listed.some((r) => r.chat_id === "inbox")).toBe(true);
    expect(await portal.result("session_of", "chat-1")).toBe(session);
    expect(await portal.result("chat_of", session)).toBe("chat-1");

    const file = { filename: "note.txt", content_type: "text/plain", data: Buffer.from("hello file").toString("base64") };
    expect(await portal.result("inbound", "chat-1", "hi there", [file], "msg-1")).toMatchObject({
      delivery: "started",
      id: "msg-1",
    });
    await portal.waitFor((c) => c.call === "turn_finished");

    const turn = portal.hubCalls.filter((c) => ["turn_started", "tool", "outgoing", "turn_finished"].includes(c.call));
    expect(turn.map((c) => c.call)).toEqual(["turn_started", "tool", "tool", "outgoing", "outgoing", "turn_finished"]);
    expect(turn[0]!.args).toEqual(["chat-1"]);
    expect(turn[1]!.args).toEqual([session, "call-1", "terminal", "ls", "running"]);
    expect(turn.slice(3, 5).map((c) => [c.args[0], c.args[2]])).toEqual([
      ["chat-1", "echo:"],
      ["chat-1", "echo: hi there (1 file)"],
    ]);
    expect(turn[3]!.args[1]).toBe(turn[4]!.args[1]);
    expect(turn[5]!.args).toEqual(["chat-1", "success"]);

    const thread = (await portal.result("thread_page", session, null, null)) as { title: string; messages: Array<{ role: string; text: string }> };
    expect(thread.title).toBe("First thread");
    expect(thread.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(thread.messages[0]!.text).toStartWith("hi there\n[attached: ");
    expect(thread.messages[1]!.text).toBe("echo: hi there (1 file)");
  });

  test("member messages stay in their own profile without switching the owner's, and stop on revocation", async () => {
    const { portal, runtime } = await setup();
    mkdirSync(join(runtime.rootHome, "profiles", "work"));
    await runtime.store.setKv("portal:role:work", "admin");
    const other = await runtime.ensureChat("portal", "elsewhere", { profile: "work", userId: "member", title: "Other chat" });
    await runtime.ensureChat("portal", "private", { profile: "personal", title: "Not a member chat" });
    await runtime.store.setKv("portal:role:personal", "user");
    const { session } = await portal.result("member_inbound", "personal", null, "hello") as { session: string };
    await portal.waitFor((c) => c.call === "turn_finished");
    expect(await portal.result("member_sessions", "personal")).toMatchObject([{ id: session, preview: "hello" }]);
    expect(await portal.call("use_profile", "personal")).toMatchObject({ type: "value" });
    expect(await portal.result("profiles")).toEqual({ profile: "default", profiles: ["default"] });
    expect((await runtime.store.getMessages(session)).map(m => m.content)).toEqual(["hello", "echo: hello (0 files)"]);

    expect(await portal.call("member_inbound", "personal", other.id, "wrong thread")).toMatchObject({ type: "value" });
    expect(await runtime.store.getMessages(other.id)).toHaveLength(0);
    expect(await portal.call("member_edit", "personal", other.id, "title", "mine")).toMatchObject({ type: "value" });
    expect((await runtime.store.getSession(other.id))?.title).toBe("Other chat");
    await runtime.store.setKv("portal:role:personal", "revoked");
    expect(await portal.call("member_inbound", "personal", session, "too late")).toMatchObject({ type: "value" });
    expect(await runtime.store.getMessages(session)).toHaveLength(2);
  });

  test("posts status updates to the addressed thread without opening another one", async () => {
    const { portal, link } = await setup();
    const session = await portal.result("new_thread", "parent-chat", "Parent") as string;
    expect(await link.post(session, "worker update")).toBe("parent-chat");
    expect(await link.post("parent-chat", "scheduled update")).toBe("parent-chat");
    const thread = await portal.result("thread_page", session, null, null) as { messages: { text: string }[] };
    expect(thread.messages.map((m) => m.text)).toEqual(["worker update", "scheduled update"]);
    expect(await portal.result("session_of", session)).toBeNull();
  });

  test("rejects nonexistent threads instead of creating a chat at that address", async () => {
    const { portal, link } = await setup();
    await expect(link.post("missing-thread", "update")).rejects.toThrow();
    expect(await portal.result("session_of", "missing-thread")).toBeNull();
  });

  test("stops a running turn when the portal sends /stop", async () => {
    const { portal } = await setup({
      ...createStubFacade(),
      runTurn: (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    await portal.result("new_thread", "chat-2", "Long job");
    await portal.result("inbound", "chat-2", "work forever", []);
    await portal.waitFor((c) => c.call === "turn_started");
    await portal.result("inbound", "chat-2", "/stop", []);
    await portal.waitFor((c) => c.call === "turn_finished");
    expect(portal.hubCalls.filter((c) => c.call === "turn_finished").map((c) => c.args)).toEqual([["chat-2", "cancelled"]]);
  });

  test("keeps secrets in the shown profile's vault and refuses bad calls as value errors", async () => {
    const { portal } = await setup();

    expect(await portal.result("set_secret", "API_KEY", "s3cret-value", "for tests")).toBeNull();
    expect(await portal.result("create_secret", "API_KEY", "replacement", "changed")).toBe(false);
    const listed = (await portal.result("secrets")) as Array<Record<string, unknown>>;
    expect(listed.map((s) => [s.name, s.note, s.origin])).toEqual([["API_KEY", "for tests", "you"]]);
    expect(JSON.stringify(listed)).not.toContain("s3cret-value");
    expect(await portal.result("secret", "API_KEY")).toBe("s3cret-value");
    expect(portal.hubCalls.some((c) => c.call === "secrets_changed")).toBe(false);

    expect(await portal.call("set_secret", "not a name", "x")).toMatchObject({ type: "value" });
    expect(await portal.call("no_such_method")).toMatchObject({ type: "value", error: "no such call: no_such_method" });
    expect(await portal.call("use_profile", "ghost")).toMatchObject({ type: "value" });

    await portal.result("use_profile", "personal");
    expect(await portal.result("secrets")).toEqual([]);
    expect(await portal.result("create_secret", "API_KEY", "personal-value")).toBe(true);
    expect(await portal.result("secret", "API_KEY")).toBe("personal-value");
  });

  test("links and refreshes shared accounts across profiles through the portal and keeps cancelled logins isolated", async () => {
    const facade = echoFacade();
    const { portal, runtime } = await setup(facade);
    const home = runtime.rootHome;
    const claude = join(home, "mock-claude");
    writeFileSync(claude, `#!/bin/sh
echo 'https://claude.ai/oauth/authorize?state=test'
read -r code
[ "$code" = approved ] || exit 1
cd "$CLAUDE_CONFIG_DIR" || exit 1
echo '{"oauthAccount":{"emailAddress":"claude@example.test","accountUuid":"123"}}' > .claude.json
echo '{"claudeAiOauth":{"accessToken":"test-claude","refreshToken":"refresh"}}' > .credentials.json
`, { mode: 0o700 });
    const codex = join(home, "mock-codex");
    writeFileSync(codex, `#!/bin/sh
echo 'https://auth.openai.com/codex/device'
echo 'TEST-ABCDE'
echo '{"tokens":{"access_token":"test-openai","refresh_token":"refresh"}}' > "$CODEX_HOME/auth.json"
`, { mode: 0o700 });
    facade.signIns = new ProviderSignIns(() => runtime.emit("providers_changed"), {
      "claude-subscription": claude, "openai-codex": codex,
    });
    cleanups.push(() => facade.signIns?.shutdown());
    const auth = new AuthLoader({ profileHome: home, env: {} });
    const start = async (provider: string) =>
      await portal.result("start_account_signin", provider, null) as { attempt: string; mode: string };
    const provider = "claude-subscription";
    const cancelled = await start(provider);
    await portal.result("cancel_account_signin", provider, cancelled.attempt);
    expect(await portal.call("finish_account_signin", provider, cancelled.attempt, "approved")).toMatchObject({ type: "value" });
    expect(auth.peek(provider)).toBeNull();

    // Signing in from a non-default profile writes to the shared store and stays valid across profile switches.
    await portal.result("use_profile", "personal");
    for (const outcome of ["added", "refreshed"]) {
      const prompt = await start(provider);
      expect(prompt.mode).toBe("paste");
      await portal.result("use_profile", outcome === "added" ? "default" : "personal");
      expect(await portal.result("finish_account_signin", provider, prompt.attempt, "approved")).toMatchObject({ outcome, email: "claude@example.test" });
    }
    expect(accountSettings(home, provider).accounts).toHaveLength(1);
    expect(auth.peek(provider)).toMatchObject({ accessToken: "test-claude" });

    await portal.result("use_profile", "personal");
    const prompt = await start("openai-codex");
    expect(prompt).toMatchObject({ mode: "code", user_code: "TEST-ABCDE" });
    let state;
    do {
      await Bun.sleep(5);
      state = await portal.result("account_signin", "openai-codex", prompt.attempt) as { status: string };
    } while (state.status === "pending");
    expect(state).toMatchObject({ status: "done", result: { outcome: "added" } });
    expect(auth.peek("openai-codex")).toMatchObject({ accessToken: "test-openai" });
  });

  test("redials with the same handshake after the server drops the link", async () => {
    const { portal, link } = await setup();
    portal.dropConnection();
    while (portal.handshakes.length < 2) await Bun.sleep(10);
    await link.waitConnected();
    expect(portal.handshakes[1]!.url.searchParams.get("backend")).toBe("bun");
    expect(await portal.result("profiles")).toMatchObject({ profile: "default" });
  });
});

describe("PortalLink mid-turn delivery", () => {
  test("queues mid-turn messages, reports them steered when drained, and resyncs active turns on reconnect", async () => {
    const gate = Promise.withResolvers<void>();
    let steerStore: import("../../../../agent/src/db/sessions.ts").SessionStore | null = null;
    const { portal, link, runtime } = await setup({
      ...createStubFacade(),
      runTurn: async (request, callbacks) => {
        callbacks.tool({ callId: "t-1", name: "terminal", context: "sleep 480", state: "running" });
        await gate.promise;
        const queued = request.steering?.drain() ?? [];
        for (const item of queued) {
          const row = await steerStore!.appendMessage({
            sessionId: request.session.id,
            role: "user",
            content: item.content,
            timestamp: item.timestamp,
            displayKind: "steer",
          });
          callbacks.steer?.({ id: item.id, text: item.content, rowId: row.id });
        }
        callbacks.tool({ callId: "t-1", name: "terminal", context: "sleep 480", state: "done" });
        return { text: "all set", outcome: "success" };
      },
    });
    steerStore = runtime.store;

    const session = (await portal.result("new_thread", "chat-steer", "Steer test")) as string;
    const first = (await portal.result("inbound", "chat-steer", "work on pr", [], "m1")) as Record<string, unknown>;
    expect(first).toMatchObject({ delivery: "started", id: "m1" });
    expect(typeof first.row_id).toBe("number");

    await portal.waitFor((c) => c.call === "tool" && c.args[4] === "running");

    const second = (await portal.result("inbound", "chat-steer", "also check logs", [], "m2")) as Record<string, unknown>;
    expect(second).toMatchObject({ delivery: "queued", id: "m2", text: "also check logs" });

    // Dropping the link mid-turn simulates a portal restart; reconnect must restore running tool + queued message.
    portal.dropConnection();
    while (portal.handshakes.length < 2) await Bun.sleep(10);
    await link.waitConnected();
    await portal.waitFor((c) => c.call === "sync_turns");
    const synced = portal.hubCalls.find((c) => c.call === "sync_turns")!;
    expect(synced.args[0]).toEqual([
      {
        session,
        chat: "chat-steer",
        tools: [{ callId: "t-1", name: "terminal", context: "sleep 480", state: "running" }],
        queued: [{ id: "m2", text: "also check logs", timestamp: second.timestamp }],
      },
    ]);

    gate.resolve();
    await portal.waitFor((c) => c.call === "message_steered");
    const steered = portal.hubCalls.find((c) => c.call === "message_steered")!;
    expect(steered.args[0]).toBe("chat-steer");
    expect(steered.args[1]).toBe("m2");
    expect(typeof steered.args[2]).toBe("number");
    await portal.waitFor((c) => c.call === "turn_finished");

    const thread = (await portal.result("thread_page", session, null, null)) as { messages: Array<{ role: string; text: string }> };
    expect(thread.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["work on pr", "also check logs"]);
    const stored = await runtime.store.getMessages(session);
    expect(stored.filter((m) => m.role === "user").map((m) => [m.content, m.display_kind ?? null])).toEqual([
      ["work on pr", null],
      ["also check logs", "steer"],
    ]);
  });

  test("snoozing hides a thread, wakes it on schedule, unsnoozes on user reply, and clears on archive", async () => {
    const { portal, runtime } = await setup();

    const sWake = (await portal.result("new_thread", "chat-wake", "Wake me up")) as string;
    const sReply = (await portal.result("new_thread", "chat-reply", "Reply early")) as string;
    const sArch = (await portal.result("new_thread", "chat-arch", "Archive later")) as string;

    // Backdate sWake so we can prove waking bumps its sidebar timestamp to today.
    const oldTs = Math.floor(Date.now() / 1000) - 5 * 86_400;
    await runtime.store.db.updateTable("sessions").set({ started_at: oldTs, last_activity_at: oldTs }).where("id", "=", sWake).execute();

    const now = Date.now() / 1000;
    await portal.result("set_snooze", sWake, now + 0.35);
    await portal.result("set_snooze", sReply, now + 3600);
    await portal.result("set_snooze", sArch, now + 7200);

    const activeWhileSnoozed = (await portal.result("sessions")) as Array<{ id: string }>;
    expect(activeWhileSnoozed.map((r) => r.id)).not.toContain(sWake);
    expect(activeWhileSnoozed.map((r) => r.id)).not.toContain(sReply);
    expect(activeWhileSnoozed.map((r) => r.id)).not.toContain(sArch);
    expect(await portal.result("is_snoozed", sWake)).toBe(true);

    const snoozed = (await portal.result("snoozed_sessions")) as Array<{ id: string; snoozed_until: number }>;
    expect(snoozed.map((r) => r.id)).toEqual([sWake, sReply, sArch]);

    // Replying into a snoozed thread immediately unsnoozes it.
    await portal.result("inbound", "chat-reply", "actually do it now", [], "m-unsnooze");
    await portal.waitFor((c) => c.call === "turn_finished" && c.args[0] === "chat-reply");
    expect(await portal.result("is_snoozed", sReply)).toBe(false);

    // Archiving a snoozed thread clears its snooze so it never wakes back up.
    await portal.result("set_archived", sArch, true);
    expect(await portal.result("is_snoozed", sArch)).toBe(false);

    // Waiting for sWake's timer fires snooze_woke, moves it back to active sessions, and bumps started_at.
    await portal.waitFor((c) => c.call === "snooze_woke" && c.args[0] === sWake);
    const wokeCall = portal.hubCalls.find((c) => c.call === "snooze_woke" && c.args[0] === sWake)!;
    expect(wokeCall.args[1]).toBe("Wake me up");
    expect(await portal.result("is_snoozed", sWake)).toBe(false);

    const activeAfterWake = (await portal.result("sessions")) as Array<{ id: string; started_at: number }>;
    const wokeRow = activeAfterWake.find((r) => r.id === sWake);
    expect(wokeRow).toBeDefined();
    expect(wokeRow!.started_at).toBeGreaterThanOrEqual(now);
    const remainingSnoozed = (await portal.result("snoozed_sessions")) as Array<{ id: string }>;
    expect(remainingSnoozed).toEqual([]);
  });
});
