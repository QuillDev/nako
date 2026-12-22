/**
 * Modules the owner keeps outside this repository, in `<agent home>/modules/<name>/index.ts`.
 * They get the SDK below when they load and never import Nako's code. See docs/modules.md.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { defineModule, defineTool, type ModuleActions, type ModuleStore, type NakoModule, type ToolContext } from "./api.ts";

export const SDK_VERSION = 1;
const LOAD_TIMEOUT_MS = 10_000;

export type CustomContext<S = Record<string, unknown>> = {
  /** Nako's home folder; images belong in its `images` folder. */
  home: string;
  settings: S;
  /** The module's own saved values. */
  store: ModuleStore;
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
  /** Runs when the module turns on. `every` timers stop when it turns off. */
  start?(ctx: CustomContext<z.output<T>> & { every(ms: number, handler: () => unknown): void }): unknown;
};

const sdk = {
  z,
  defineModule: <T extends z.ZodObject>(module: CustomModule<T>) => module as unknown as CustomModule,
  defineTool: <P extends z.ZodType>(tool: CustomTool<P>) => tool as unknown as CustomTool,
};
export type NakoSdk = typeof sdk;

const Exports = z.object({
  title: z.string().min(1),
  settings: z.instanceof(z.ZodObject, { error: "must be a z.object from the SDK" }),
  tools: z.function().optional(),
  start: z.function().optional(),
});

function contextFor({ rootHome, settings, store, secret, notify, post }: ModuleActions): CustomContext {
  return { home: rootHome, settings, store, secret, notify, post };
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
    start: async (ctx) => {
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
