import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../agent/src/db/database.ts";
import { type AgentRuntimeFacade, createStubFacade, NakoRuntime } from "../../agent/src/runtime.ts";
import { PortalLink } from "../../agent/src/transports/portal-link.ts";
import { chatRefsForHub } from "./chat-refs.ts";
import type { Hub as HubApi } from "./hub/api.ts";
import { Hub } from "./hub/hub.ts";
import { GroupInspector } from "./overview/overview.ts";
import { portal, portalOrigin, requireLogin } from "./reply.ts";
import { groupHandlers, groupRoutes } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import { ShownFiles, sessionsRoutes } from "./routes/sessions.ts";
import { StateDbPool } from "./state-db.ts";
import { Store } from "./store/store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const PICK = { provider: "openai", model: "gpt-test" };

/** Portal (hub, loopback and owner routes) wired to a real agent link, with the owner viewing `personal`. */
async function viewingPersonal() {
  const root = mkdtempSync(join(tmpdir(), "nako-profile-routing-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "profiles", "personal"), { recursive: true });
  const db = await openDatabase(join(root, "state.db"));
  const ran: Array<{ profile: string; text: string }> = [];
  const facade: AgentRuntimeFacade = {
    ...createStubFacade(),
    runTurn: (request) => {
      ran.push({ profile: request.profile, text: request.text });
      return Promise.resolve({ text: `done: ${request.text}`, outcome: "success" });
    },
    sessionModel: () => Promise.resolve({}),
    setSessionModel: () => Promise.resolve(null),
  };
  const runtime = new NakoRuntime({ rootHome: root, database: db, profile: "default", facade });
  cleanups.push(() => runtime.close());
  const link = new PortalLink(runtime, { portalDir: root });
  const rpc = link.methods() as Record<string, (...args: unknown[]) => unknown>;

  let now = 1764633600;
  const clock = () => ++now;
  const store = new Store(join(root, "portal.db"), { clock });
  cleanups.push(() => store.close());
  const passkey = new TextEncoder().encode("pk");
  store.addCredential(passkey, new TextEncoder().encode("key"), 0, "dev");
  const cookie = store.startLogin(passkey);

  const hub = new Hub((async (method: string, ...args: unknown[]) => {
    const fn = rpc[method];
    if (!fn) throw new Error(`no such call: ${method}`);
    return fn(...args);
  }) as never, { warn: () => {} });
  hub.connected = true;
  const api = hub as unknown as HubApi;
  const chatRefs = chatRefsForHub(api);
  const stateDb = StateDbPool.forDatabase(db, { clock });
  const portalState = await stateDb.portalState();
  for (const profile of ["default", "personal"]) {
    await portalState.putModelPreset({ id: `p-${profile}`, name: "Good Code", pick: PICK }, profile);
  }
  const inspector = new GroupInspector(stateDb);
  const origin = portalOrigin("https://portal.example.test");
  const groups = groupHandlers({ store, stateDb, hub: api, inspector, chatRefs, readOnly: false, clock });
  const pubApp = portal(origin, {
    ...sessionsRoutes(store, origin, hub, new ShownFiles(clock), { stateDb, inspector, chatRefs }),
    ...groupRoutes(groups, (req) => requireLogin(store, req, "__Host-portal")),
  });
  const locApp = localApp("tok", { store, stateDb, hub: api, groups, chatRefs });

  const request = async (app: typeof locApp, headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const res = await app(new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
    return { status: res.status, data: await res.json() as Record<string, unknown> };
  };
  const loc = (method: string, path: string, body?: unknown) => request(locApp, { Authorization: "Bearer tok" }, method, path, body);
  const pub = (method: string, path: string, body?: unknown) => request(pubApp, {
    Host: "portal.example.test", Origin: "https://portal.example.test", Cookie: `__Host-portal=${cookie}`,
  }, method, path, body);
  /** The chats the owner sees in Portal's list. */
  const shownChats = async () => ((await pub("GET", "/api/sessions")).data as unknown as Array<{ id: string }>).map((r) => r.id);

  const defaultThread = await runtime.ensureChat("portal", "defaultchat00001", { title: "Default work", profile: "default" });
  await rpc.use_profile!("personal");
  store.setMeta("profile", "personal");
  return { runtime, link, loc, shownChats, ran, defaultThread };
}

async function messagesOf(runtime: NakoRuntime, session: string) {
  return (await runtime.store.getMessages(session)).map((m) => [m.role, m.content]);
}

async function until(check: () => boolean, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

test("a follow-up to another profile's thread runs there while Portal shows a different profile", async () => {
  const { runtime, loc, shownChats, ran, defaultThread } = await viewingPersonal();

  const sent = await loc("POST", `/sessions/${defaultThread.id}/messages`, { text: "check the review" });
  expect(sent.status).toBe(200);
  expect(sent.data.status).toBe("started");
  await until(() => ran.length === 1);

  expect(ran).toEqual([{ profile: "default", text: expect.stringContaining("check the review") }]);
  await until(() => runtime.turns().length === 0);
  expect(await messagesOf(runtime, defaultThread.id)).toEqual([["user", expect.stringContaining("check the review")], ["assistant", "done: check the review"]]);
  expect((await runtime.store.listSessions({ source: "portal", profileName: "personal", limit: 50 })).map((s) => s.chat_id)).toEqual(["inbox"]);
  expect(await shownChats()).not.toContain(defaultThread.id);

  expect((await loc("GET", `/sessions/${defaultThread.id}`)).data.title).toBe("Default work");
});

test("a thread spawned for another profile starts in that profile, and an unnamed spawn in the shown one", async () => {
  const { runtime, loc, shownChats, ran } = await viewingPersonal();

  const forDefault = await loc("POST", "/sessions", { text: "review PR", preset: "Good Code", profile: "default" });
  expect(forDefault.status).toBe(200);
  const unnamed = await loc("POST", "/sessions", { text: "plan the trip", preset: "Good Code" });
  expect(unnamed.status).toBe(200);
  await until(() => ran.length === 2);

  expect((await runtime.store.getSession(String(forDefault.data.session)))?.profile_name).toBe("default");
  expect((await runtime.store.getSession(String(unnamed.data.session)))?.profile_name).toBe("personal");
  expect(ran.toSorted((a, b) => a.profile.localeCompare(b.profile)).map((r) => r.profile)).toEqual(["default", "personal"]);
  const shown = await shownChats();
  expect(shown).toContain(String(unnamed.data.session));
  expect(shown).not.toContain(String(forDefault.data.session));

  const ghost = await loc("POST", "/sessions", { text: "x", preset: "Good Code", profile: "ghost" });
  expect(ghost.status).toBe(400);
  expect(await runtime.store.listSessions({ source: "portal", profileName: "ghost", limit: 50 })).toEqual([]);
});

test("a profile's notifications land in its own Notifications chat, not the one Portal shows", async () => {
  const { runtime, link } = await viewingPersonal();

  expect(await link.post("inbox", "review follow-ups: 2 open", "default")).toBe("inbox");
  expect(await link.post("inbox", "trip reminder", "personal")).toBe("inbox");

  const inbox = async (profile: string) => (await runtime.findChat("portal", "inbox", profile))!.id;
  expect((await messagesOf(runtime, await inbox("default"))).map(([, text]) => text)).toEqual(["review follow-ups: 2 open"]);
  expect((await messagesOf(runtime, await inbox("personal"))).map(([, text]) => text)).toEqual(["trip reminder"]);
});
