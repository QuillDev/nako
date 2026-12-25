/** Renews the made-up ChatGPT login in a home as the TypeScript does: renew.ts <home> <fake login service> <checkout>. */
import "./offline.ts";
const [home, url, root] = process.argv.slice(2) as [string, string, string];
const { AuthLoader } = await import(`${root}/agent/src/providers/auth.ts`) as typeof import("../../agent/src/providers/auth.ts");
if (!url.startsWith("http://127.0.0.1:")) throw new Error("only a fake login service");
const real = globalThis.fetch;
const near = ((u: any, o: any) => { if (!String(u).startsWith("http://127.0.0.1:")) throw new Error(`blocked ${u}`); return real(u, o); }) as typeof fetch;
await new AuthLoader({ rootHome: home, env: {}, fetch: near, codexTokenUrl: url, agyCommand: null }).resolve("openai-codex").catch(() => undefined);
process.exit(0);
