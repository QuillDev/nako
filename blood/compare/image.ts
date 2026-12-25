/** Runs the calls image.py made with the TypeScript image tool: image.ts <calls.json> <home> <fake ChatGPT>. */
import "./offline.ts";
import { AuthLoader } from "../../agent/src/providers/auth.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { CODEX_BASE_URL } from "../../portal/server/gateway/modules/api.ts";
import { createImage } from "../../portal/server/gateway/modules/image/index.ts";
const [calls, home, chatgpt] = process.argv.slice(2) as [string, string, string];
const real = globalThis.fetch;
const fake = ((url: any, o: any) => { if (!String(url).startsWith(CODEX_BASE_URL)) throw new Error(`blocked ${url}`); return real(String(url).replace(CODEX_BASE_URL, chatgpt), o); }) as typeof fetch;
globalThis.fetch = (() => { throw new Error("blocked"); }) as any;
const auth = new AuthLoader({ rootHome: home, fetch: fake });
const r = new ToolRegistry();
r.registerAll((createImage({ fetch: fake }) as any).tools({ rootHome: home, settings: { providers: ["antigravity", "openai-codex"] }, providerAuth: async () => auth }));
for (const args of await Bun.file(calls).json()) console.log(JSON.stringify(await r.call("image_generate", args, { sessionId: "s", accountId: "default", rootHome: home, cwd: home })));
process.exit(0);
