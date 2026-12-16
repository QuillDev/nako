import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSessionAccounts, openDatabase } from "../../../../agent/src/db/database.ts";
import { createDiscord } from "../modules/discord/index.ts";
import { erp } from "../modules/erp/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("timed out");
}

type Socket = ServerWebSocket<{ n: number }>;

/** A stand-in Discord: a gateway that tells IDENTIFY from RESUME, and a REST API that keeps what the bot posts. */
function fakeDiscord() {
  const sockets: Socket[] = [];
  const opened: Array<"identify" | "resume"> = [];
  const closed: number[] = [];
  const posts: Array<{ channel: string; content: string }> = [];
  const server = Bun.serve<{ n: number }>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/users/123456789012345678") return Response.json({ id: "123456789012345678", username: "sky", global_name: "Alex" });
      if (url.pathname === "/users/@me/channels" && (await req.json()).recipient_id === "123456789012345678") return Response.json({ id: "DM9", type: 1 });
      if (url.pathname.startsWith("/gateway") && srv.upgrade(req, { data: { n: sockets.length } })) return;
      if (url.pathname === "/channels/101") return Response.json({ id: "101", type: 1, recipients: [{ id: "201" }] });
      const channel = url.pathname.match(/channels\/([^/]+)\/messages$/)?.[1];
      if (channel && req.method === "POST") {
        posts.push({ channel, content: (await req.json() as { content: string }).content });
        return Response.json({ id: `m${posts.length}` });
      }
      return Response.json({ id: "x" });
    },
    websocket: {
      open(ws) { sockets.push(ws); ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } })); },
      message(ws, raw) {
        const op = (JSON.parse(String(raw)) as { op: number }).op;
        if (op === 2) {
          opened.push("identify");
          ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "S1", resume_gateway_url: `ws://127.0.0.1:${server.port}/gateway`, user: { id: "BOT" } } }));
        }
        if (op === 6) { opened.push("resume"); ws.send(JSON.stringify({ op: 0, s: 2, t: "RESUMED", d: {} })); }
      },
      close(ws, code) { closed.push(code); sockets.splice(sockets.indexOf(ws), 1); },
    },
  });
  cleanups.push(() => void server.stop(true));
  const say = (id: string, content: string, group = false) => {
    expect(sockets).toHaveLength(1);
    sockets[0]!.send(JSON.stringify({ op: 0, s: 3, t: "MESSAGE_CREATE", d: { id, channel_id: group ? "102" : "101", ...(group ? { guild_id: "301", mentions: [{ id: "BOT" }] } : {}), content, author: { id: "201", username: "alex" } } }));
  };
  return { sockets, opened, closed, posts, say, connection: { gatewayUrl: `ws://127.0.0.1:${server.port}/gateway`, apiUrl: `http://127.0.0.1:${server.port}` } };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-discord-module-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let turns = 0;
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async () => ({ text: `reply ${++turns}`, outcome: "success" }),
  } });
  cleanups.push(() => runtime.close());
  process.env.DISCORD_BOT_TOKEN = "t";
  cleanups.push(() => { delete process.env.DISCORD_BOT_TOKEN; });
  const discord = fakeDiscord();
  const host = () => {
    const made = new ModuleHost({ runtime, modules: [createDiscord(discord.connection), erp], portal: async () => ({}), notify: async () => undefined, post: async () => {}, judge: async () => null });
    cleanups.push(() => made.stop());
    return made;
  };
  return { runtime, discord, host };
}

test("a handover resumes Discord's session in the new Nako, each message is answered once, and the old Nako can still send while it finishes", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } } });
  const old = host();
  old.start();
  await until(() => discord.opened.length === 1);
  discord.say("u1", "before");
  await until(() => discord.posts.length === 1);

  const handed = old.suspend();
  const next = host();
  next.start(handed);
  await until(() => discord.opened.length === 2 && discord.sockets.length === 1);
  expect(discord.opened).toEqual(["identify", "resume"]);
  // The old connection closed without ending the session (1000 would).
  expect(discord.closed).toEqual([4000]);

  discord.say("u2", "after", true);
  await until(() => discord.posts.length === 2);
  await Bun.sleep(100);
  expect(discord.posts).toEqual([{ channel: "101", content: "reply 1" }, { channel: "102", content: "reply 2" }]);
  await next.deliver("discord", { chatId: "G1" }, "from cron");
  await old.deliver("discord", { chatId: "G1" }, "from a turn the old one finishes");
  expect(discord.posts.slice(2)).toEqual([{ channel: "G1", content: "from cron" }, { channel: "G1", content: "from a turn the old one finishes" }]);
  // Still one gateway connection: sending never reconnected the old Nako.
  expect(discord.sockets).toHaveLength(1);
  expect(discord.opened).toEqual(["identify", "resume"]);
});

test("Discord connects only while enabled, and --no-discord keeps it off", async () => {
  const { runtime, discord, host } = await setup();
  const live = host();
  live.start();
  await Bun.sleep(100);
  expect(discord.opened).toEqual([]);

  await live.set("discord", { enabled: true });
  await until(() => discord.sockets.length === 1);
  expect(live.platforms()).toEqual(["discord"]);
  await runtime.store.createSession({ source: "discord", chatId: "DM1:U1", userId: "U1", chatType: "dm", displayName: "Sam" });
  await runtime.store.createSession({ source: "discord", chatId: "G1:U1", userId: "U1", chatType: "channel", displayName: "Sam" });
  const erpSettings = async () => (await live.view()).find((m) => m.name === "erp")!;
  const targets = async () => (await erpSettings()).fields.find((f) => f.key === "alert_target")!.destinations;
  expect(await targets()).toEqual([{ target: "discord:DM1", label: "Discord · Sam" }]);
  await live.set("erp", { settings: { alert_target: "discord:DM1" } });
  await live.set("discord", { enabled: false });
  await until(() => discord.sockets.length === 0);
  expect(live.platforms()).toEqual([]);
  expect(discord.closed).toEqual([1000]);
  expect(await targets()).toEqual([]);
  expect((await erpSettings()).settings.alert_target).toBe("discord:DM1");

  await runtime.config.set({ modules: { discord: { enabled: true } } });
  const flagged = new ModuleHost({ runtime, modules: [createDiscord(discord.connection)], off: ["discord"], portal: async () => ({}), notify: async () => undefined, post: async () => {}, judge: async () => null });
  cleanups.push(() => flagged.stop());
  flagged.start();
  await Bun.sleep(100);
  expect(discord.opened).toEqual(["identify"]);
});

test("imported Discord history offers no account, DM destination or way to send a reply", async () => {
  const { runtime, discord, host } = await setup();
  const { store } = runtime;
  const old = await store.createSession({ source: "discord", chatId: "DM2", userId: "123456789012345678", chatType: "dm" });
  await store.db.updateTable("sessions").set({ profile_name: "other", account_id: "" }).where("id", "=", old.id).execute();
  await migrateSessionAccounts(store.db, store.kind);
  const chatId = (await store.getSession(old.id))!.chat_id!;
  const live = host();
  live.start();
  const settings = await live.set("discord", { enabled: true });
  await until(() => discord.opened.length === 1);
  expect(settings.find((m) => m.name === "discord")!.fields.find((f) => f.key === "my_account")!.accounts).toEqual([]);
  expect(settings.find((m) => m.name === "erp")!.fields.find((f) => f.key === "alert_target")!.destinations).toEqual([]);
  expect(live.sink("discord", chatId)).toBeUndefined();
  const send = async () => live.deliver("discord", { chatId }, "private");
  await expect(send()).rejects.toThrow();
  expect(discord.posts).toEqual([]);
});

test("a verified Discord account receives DM me without becoming an owner, and clearing it cannot send to the home channel", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.access.add("discord-owners", ["OWNER"]);
  const live = host();
  live.start();
  const id = "123456789012345678";
  const account = await live.account("discord", id);
  expect(account.label).toContain("@sky");
  expect(account.label).toContain("Alex");
  const saved = await live.set("discord", { enabled: true, settings: { my_account: id } });
  expect(saved.find((m) => m.name === "discord")!.fields[0]!.accounts).toContainEqual(account);
  const me = saved.find((m) => m.name === "erp")!.fields.find((f) => f.key === "alert_target")!.destinations![0]!;
  expect(me.target).toBe("discord:me");
  await live.deliver("discord", { chatId: "me" }, "private");
  expect(await runtime.access.get("discord-owners")).toEqual(["OWNER"]);
  await live.set("discord", { settings: { my_account: "" } });
  await expect(live.deliver("discord", { chatId: "me" }, "not for home")).rejects.toThrow();
  expect(discord.posts).toEqual([{ channel: "DM9", content: "private" }]);
});
