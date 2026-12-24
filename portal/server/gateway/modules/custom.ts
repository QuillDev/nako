/**
 * Modules the owner keeps outside this repository, in `<agent home>/modules/<name>/index.ts`.
 * They get the SDK below when they load and never import Nako's code. See docs/modules.md.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { type AccountService, provideAccount } from "../../../../agent/src/providers/account-services.ts";
import { LoginRefused } from "../../../../agent/src/providers/work-oauth.ts";
import { McpConnection } from "../../../../agent/src/mcp/client.ts";
import { mcpToolName, type ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import { McpTokenStore } from "../../../../agent/src/mcp/oauth.ts";
import { type MemberService, provideMemberService, ServiceReconnect } from "../delegation/member-services.ts";
import { syncSource } from "../docs/sync-source.ts";
import type { DocumentProvider } from "../docs/sync-types.ts";
import { type AppConfig, defineModule, defineTool, documentSettings, Fernet, HttpStatusError, type ModuleActions, type ModuleStore, type NakoModule, scheduleDocuments, type ToolContext } from "./api.ts";

export const SDK_VERSION = 1;
const LOAD_TIMEOUT_MS = 10_000;

export type CustomContext<S = Record<string, unknown>> = {
  /** Nako's home folder; images belong in its `images` folder. */
  home: string;
  settings: S;
  /** The module's own saved values. */
  store: ModuleStore;
  /** A value from .env. */
  env(name: string): string | undefined;
  /** The value of a vault secret one of the module's `secret` settings names. */
  secret(name: string): string | null;
  /** Posts to the owner's inbox. */
  notify(text: string): Promise<void>;
  /** Posts to a send_message target, like slack:C123 or portal:inbox. */
  post(target: string, text: string): Promise<void>;
};

export type CustomTool<P extends z.ZodType = z.ZodType> = {
  /** Starts with the module's folder name and an underscore. */
  name: string;
  description: string;
  parameters: P;
  execute(args: z.output<P>, call: Pick<ToolContext, "cwd" | "signal" | "sessionId">): Promise<unknown>;
};

export type CustomModule<T extends z.ZodObject = z.ZodObject> = {
  title: string;
  /** Label each field with `.meta({ label, kind })`. */
  settings: T;
  tools?(ctx: CustomContext<z.output<T>>): CustomTool[];
  /** Why these settings can't be used, or null. */
  validate?(ctx: CustomContext<z.output<T>>, config: AppConfig): string | null;
  /** An MCP server this module connects. Return only its name while the module is off. */
  mcp?(ctx: CustomContext<z.output<T>>, config: AppConfig, enabled: boolean): ModuleMcpServer;
  /** Lets members sign in with their own account. Loaded by Portal too, so it gets no context. */
  account?: AccountService;
  /** Tools for a member's own account. Nako holds the login and checks who may use it. */
  member?: MemberService;
  /** Documents to keep searchable. Needs `documentSettings` in the settings; null skips syncing. */
  documents?(ctx: CustomContext<z.output<T>>, config: AppConfig): DocumentProvider<unknown> | null;
  /** Runs when the module turns on. `every` timers stop when it turns off. */
  start?(ctx: CustomContext<z.output<T>> & { every(ms: number, handler: () => unknown): void }): unknown;
};

const sdk = {
  z,
  /** For modules that connect a service. */
  services: { documentSettings, Fernet, HttpStatusError, LoginRefused, McpConnection, McpTokenStore, mcpToolName, refreshAuthorization, ServiceReconnect, syncSource },
  defineModule: <T extends z.ZodObject>(module: CustomModule<T>) => module as unknown as CustomModule,
  defineTool: <P extends z.ZodType>(tool: CustomTool<P>) => tool as unknown as CustomTool,
};
export type NakoSdk = typeof sdk;

const Exports = z.object({
  title: z.string().min(1),
  settings: z.instanceof(z.ZodObject, { error: "must be a z.object from the SDK" }),
  tools: z.function().optional(),
  start: z.function().optional(),
  validate: z.function().optional(),
  mcp: z.function().optional(),
  documents: z.function().optional(),
  account: z.looseObject({ label: z.string().min(1), issuer: z.url(), register: z.function(), authorization: z.function(), signIn: z.function() }).optional(),
  member: z.looseObject({ servers: z.function(), matches: z.function(), tools: z.function() }).optional(),
});

function contextFor({ rootHome, settings, store, env, secret, notify, post }: ModuleActions): CustomContext {
  return { home: rootHome, settings, store, env, secret, notify, post };
}

function adapt(name: string, custom: CustomModule): NakoModule {
  return defineModule({
    name,
    title: custom.title,
    custom: true,
    settings: custom.settings,
    tools: (ctx) => (custom.tools?.(contextFor(ctx)) ?? []).map((tool) => defineTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ownerOnly: true,
      execute: (args, { cwd, signal, sessionId }) => tool.execute(args, { cwd, signal, sessionId }),
    })),
    validate: custom.validate && ((ctx, config) => custom.validate!(contextFor(ctx), config)),
    mcp: custom.mcp && ((ctx, config, enabled) => custom.mcp!(contextFor(ctx), config, enabled)),
    start: async (ctx) => {
      if (custom.documents) {
        const config = await ctx.config();
        const provider = custom.documents(contextFor(ctx), config);
        if (provider) scheduleDocuments({ ...ctx, settings: documentSettings.parse(ctx.settings) }, () => provider);
      }
      await custom.start?.({ ...contextFor(ctx), every: (ms, handler) => ctx.every(ms, async () => { await handler(); }) });
      return {};
    },
  });
}

async function load(name: string, path: string): Promise<NakoModule> {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error("the folder name can only use lowercase letters, numbers and underscores");
  const file = await import(pathToFileURL(path).href) as { sdk?: unknown; default?: unknown };
  if (typeof file.sdk !== "number") throw new Error("it doesn't export its sdk version");
  if (file.sdk !== SDK_VERSION) throw new Error(`made for ${file.sdk > SDK_VERSION ? "a newer" : "an older"} version of Nako`);
  if (typeof file.default !== "function") throw new Error("its default export isn't a function");
  const custom = await file.default(sdk) as CustomModule;
  const parsed = Exports.safeParse(custom);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`${issue.path.join(".") || "module"}: ${issue.message}`);
  }
  if (custom.account || custom.member) {
    if (name === "github" || name === "google") throw new Error("Nako already connects this service");
    if (custom.account) provideAccount(name, custom.account, custom.title);
    if (custom.member) provideMemberService(name, custom.member);
  }
  return adapt(name, custom);
}

function broken(name: string, title: string, error: unknown): NakoModule {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`modules: couldn't load ${title}:`, error);
  return defineModule({ name, title, custom: true, broken: `Couldn't load: ${reason}`, settings: z.object({}), start: async () => ({}) });
}

/** Loads every custom module once. One that can't load is listed with the reason and never runs. */
export async function loadCustomModules(rootHome: string, builtIn: readonly NakoModule[]): Promise<NakoModule[]> {
  const root = join(rootHome, "modules");
  if (!existsSync(root)) return [];
  const names = readdirSync(root).filter((name) => existsSync(join(root, name, "index.ts"))).toSorted();
  return Promise.all(names.map(async (name) => {
    if (builtIn.some((module) => module.name === name)) return broken(`custom:${name}`, name, new Error("Nako already has a module with this name"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("it took too long to load")), LOAD_TIMEOUT_MS); });
      return await Promise.race([load(name, join(root, name, "index.ts")), late]);
    } catch (error) {
      return broken(name, name, error);
    } finally {
      clearTimeout(timer);
    }
  }));
}
