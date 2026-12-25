/** Reads and changes a chat's model with the TypeScript, and shows what a turn would call, to compare with `models` in models.blood. Nothing is dialed. */
import "./offline.ts";
import { ModelService } from "../../agent/src/agent/model-service.ts";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { AuthLoader } from "../../agent/src/providers/auth.ts";
import { ProviderRegistry } from "../../agent/src/providers/registry.ts";
import { SecretsVault } from "../../agent/src/vault/vault.ts";
const [file, top] = process.argv.slice(2) as [string, string];
for (const c of await Bun.file(file).json()) {
  const rootHome = `${top}/${c.home}`, config = c.config;
  let sent: unknown[] = [];
  const fetch = (async (url: unknown, init: any) => {
    const h = new Headers(init?.headers);
    sent = [String(url), h.get("authorization") ?? h.get("x-api-key") ?? h.get("x-goog-api-key"), h.get("chatgpt-account-id") ?? ""];
    throw new Error("not dialed");
  }) as unknown as typeof globalThis.fetch;
  const vault = new SecretsVault(rootHome);
  const auth = new AuthLoader({ rootHome, config, env: {}, fetch, agyCommand: null });
  const registry = new ProviderRegistry({ auth, config, fetch, secret: n => vault.get(n) });
  const db = await openDatabase(":memory:"), store = new SessionStore(db);
  const ctx = { config, auth, registry } as never;
  const presets = async () => JSON.parse(await store.getKv("portal:model_presets") || "[]");
  const service = new ModelService({ store, rootHome } as never, { presets } as never, { getContext: async () => ctx } as never);
  const s = await store.createSession({ source: "portal", chatId: "c", ...c.session });
  if (c.said) await store.appendMessage({ sessionId: s.id, role: "user", content: "hi" });
  for (const [k, v] of Object.entries(c.kv ?? {})) await store.setKv(k.replace("$ID", s.id), v as string);
  const show = async (what: () => Promise<unknown>) => { try { return await what(); } catch (e) { return { error: (e as Error).message }; } };
  const turn = async () => {
    const session = (await store.getSession(s.id))!, request = { session } as never;
    const { pick, preset } = await service.turnPreset(request, ctx);
    const routes = service.resolveRoutes(ctx, pick.provider, pick.model);
    await service.applyRouteOptions(ctx, routes, await service.sessionSpeed(ctx, s.id, pick.speed));
    const out: unknown[] = [];
    for (const r of [...routes, null, ...registry.ownerCompletionRoutes({ provider: session.provider ?? undefined, model: session.model ?? undefined })]) {
      if (!r) { out.push("private"); continue; }
      sent = []; let problem = "";
      try { for await (const _ of r.client.stream({ model: r.model, systemPrompt: "", messages: [{ role: "user", content: "x" }] } as never)) { /* nothing arrives */ } } catch (e) { problem = (e as Error).message; }
      out.push([r.provider, r.model, r.contextWindow ?? null, r.serviceTier ?? "", ...(sent.length ? sent : [problem])]);
    }
    return [out, await service.resolveEffort(request, ctx) ?? "", (routes[0] && service.instructionsFor(preset, routes[0])) ?? ""];
  };
  const out = [await show(() => service.sessionModel(s.id)), await turn()];
  for (const change of c.changes ?? []) out.push(await show(() => service.setSessionModel(s.id, change)), await store.getKv(`handoff_from:${s.id}`), await turn());
  if (c.home === "all") for (const id of [null, "p1", "p2"]) for (const owner of [false, true]) {
    const preset = id ? (await presets()).find((p: { id: string }) => p.id === id)?.pick : undefined;
    if (id && !preset) { out.push("Shared preset unavailable"); continue; }
    const routes = registry.gatewayCompletionRoutes({ preset });
    await service.applyRouteOptions(ctx, routes, owner && preset ? preset.speed || service.defaultSpeed(ctx) : service.defaultSpeed(ctx));
    out.push([routes.map(r => [r.provider, r.model, r.contextWindow, r.serviceTier ?? ""]), preset ? preset.effort : config.model?.reasoning_effort ?? ""]);
  }
  console.log(JSON.stringify(out)); vault.close(); await db.close();
}
process.exit(0);
