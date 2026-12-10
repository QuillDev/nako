import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hub as HubApi } from "./hub/api.ts";
import { portal, portalOrigin } from "./reply.ts";
import type { GroupHandlers } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import type { StateDbPool } from "./state-db.ts";
import { Store } from "./store/store.ts";
import { WakeAlarm, wakeRoutes, type Wake, type WakeStatus } from "./wake.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-wake-"));
  let now = 1_800_000_000;
  const store = new Store(join(dir, "portal.db"), { clock: () => now });
  const passkey = new Uint8Array([1, 2, 3]);
  store.addCredential(passkey, new Uint8Array([4, 5]), 0, "phone");
  const origin = portalOrigin("https://portal.example.test");
  const alarm = new WakeAlarm(store, () => now, 20);
  const app = portal(origin, wakeRoutes(store, origin, alarm));
  const local = localApp("local-token", { store, stateDb: {} as StateDbPool, hub: {} as HubApi, groups: {} as GroupHandlers, wake: alarm });
  const signedIn = { Origin: origin.origin, Cookie: `__Host-portal=${store.startLogin(passkey)}` };
  const agent = (method: string, body?: unknown) =>
    local(new Request("http://127.0.0.1/wake", { method, headers: { Authorization: "Bearer local-token" }, body: body ? JSON.stringify(body) : undefined }));

  return {
    app,
    origin,
    signedIn,
    agent,
    advance(seconds: number) { now += seconds; },
    ring: async (title: string) => (await (await agent("POST", { title, body: "Checkout is down." })).json()) as WakeStatus,
    report: (id: string, state: string) =>
      app(new Request(`http://127.0.0.1/api/wake/${id}`, { method: "POST", headers: signedIn, body: JSON.stringify({ state }) })),
    /** A signed-in phone holding the stream open; it answers each alarm it hears with `answer`. */
    async phone(answer?: string) {
      const response = await app(new Request("http://127.0.0.1/api/wake/stream", { headers: signedIn }));
      const reader = response.body!.getReader();
      const heard: Wake[] = [];
      const listening = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          for (const line of new TextDecoder().decode(value).split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const wake = JSON.parse(line.slice(6)) as Wake;
            heard.push(wake);
            if (answer && wake.state === "sent") void this.report(wake.id, answer);
          }
        }
      })();
      await Bun.sleep(5);
      return { heard, hangUp: async () => { await reader.cancel(); await listening; } };
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("ringing reaches the phone, tells Nako it rang, and stopping it is final", async () => {
  const ctx = setup();
  try {
    const phone = await ctx.phone("ringing");
    const rang = await ctx.ring("Prod is down");
    expect(rang).toMatchObject({ phones_connected: 1, wake: { title: "Prod is down", body: "Checkout is down.", state: "ringing" } });

    const other = await ctx.phone();
    await ctx.report(rang.wake!.id, "stopped");
    await ctx.report(rang.wake!.id, "ringing");
    await Bun.sleep(5);
    expect(other.heard.map((wake) => wake.state)).toEqual(["ringing", "stopped"]);
    expect(await (await ctx.agent("GET")).json()).toMatchObject({ wake: { state: "stopped" } });

    await phone.hangUp();
    await other.hangUp();
    expect(await (await ctx.agent("GET")).json()).toMatchObject({ phones_connected: 0 });
  } finally {
    ctx.cleanup();
  }
});

test("a phone that was offline rings when it reconnects, unless the alarm is old or stopped", async () => {
  const ctx = setup();
  try {
    const ringing = await ctx.phone("ringing");
    const { wake } = await ctx.ring("Prod is down");
    await ringing.hangUp();

    ctx.advance(29 * 60);
    const back = await ctx.phone();
    expect(back.heard.map(({ id }) => id)).toEqual([wake!.id]);
    await back.hangUp();

    ctx.advance(60);
    const late = await ctx.phone();
    expect(late.heard).toEqual([]);
    await late.hangUp();

    const again = await ctx.phone("ringing");
    const next = await ctx.ring("Down again");
    await ctx.report(next.wake!.id, "stopped");
    await again.hangUp();
    const after = await ctx.phone();
    expect(after.heard).toEqual([]);
    await after.hangUp();
  } finally {
    ctx.cleanup();
  }
});

test("a test alarm no phone answers fails now instead of ringing later", async () => {
  const ctx = setup();
  try {
    const press = () => ctx.app(new Request("http://127.0.0.1/api/wake/test", { method: "POST", headers: ctx.signedIn }));
    expect((await press()).status).toBe(503);
    const phone = await ctx.phone("ringing");
    expect(phone.heard).toEqual([]);
    expect((await press()).status).toBe(200);
    await phone.hangUp();
  } finally {
    ctx.cleanup();
  }
});

test("only a signed-in owner can listen or ring", async () => {
  const ctx = setup();
  try {
    const signedOut = { Origin: ctx.origin.origin };
    expect((await ctx.app(new Request("http://127.0.0.1/api/wake/stream", { headers: signedOut }))).status).toBe(401);
    expect((await ctx.app(new Request("http://127.0.0.1/api/wake/test", { method: "POST", headers: signedOut }))).status).toBe(401);
    expect((await ctx.agent("POST", { title: " " })).status).toBe(400);
    expect(await (await ctx.agent("GET")).json()).toEqual({ wake: null, phones_connected: 0 });
  } finally {
    ctx.cleanup();
  }
});
