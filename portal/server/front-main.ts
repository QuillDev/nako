import { Database } from "bun:sqlite";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { flip } from "./flip.ts";
import { front } from "./front.ts";
import { Ceremonies, loginRoutes } from "./login.ts";
import { portal, portalOrigin } from "./reply.ts";
import { accountRoutes } from "./routes/account.ts";
import { agentRoutes } from "./routes/agent.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { signupRoutes } from "./routes/signup.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { servicesRoutes } from "./routes/services.ts";
import { voiceRoutes } from "./routes/voice.ts";
import { Environments } from "./machine/environments.ts";
import { ReleaseUpdate } from "./machine/release_update.ts";
import { Offline } from "./overview/offline.ts";
import { providersRoutes } from "./routes/providers.ts";
import { staticRoutes } from "./routes/static.ts";
import { Store } from "./store/store.ts";

// The portal: every request on port and port+1 answers here, and this does what serve.py did on a
// start (local-url, the setup link).
const [configPath, portArg] = process.argv.slice(2);
if (!configPath || !portArg) throw new Error("Usage: bun portal/server/front-main.ts <server.json> <port>");
const config = z.object({
  data: z.string(), origin: z.url(), android_cert_sha256: z.string().nullish(), android_release_dir: z.string().nullish(), desktop_release_dir: z.string().nullish(),
  home: z.string().nullish(), environments_command: z.string().nullish(), environments_stop_command: z.string().nullish(),
  // Both servers serve web-dist by default; the parity harness supplies its own web root.
  web_root: z.string().nullish(),
  code: z.string().nullish(), contact: z.string().nullish(), github_user: z.string().nullish(),
  hermes: z.array(z.string()).nullish(), agent: z.string().nullish(),
  front: z.unknown().optional(), local_url: z.string().nullish(),
}).parse(await Bun.file(configPath).json());
const port = z.coerce.number().int().min(1).max(65534).parse(portArg);
/** The parity harness moves both servers' clocks by the seconds in this file; nothing else sets it. */
function parityClock() {
  const offsetFile = process.env.PORTAL_PARITY_CLOCK_FILE;
  return offsetFile ? () => Date.now() / 1000 + Number(readFileSync(offsetFile, "utf8") || 0) : undefined;
}
const store = new Store(join(config.data, "portal.db"), { clock: parityClock() });
// The parity harness shortens the agent call timeout on both servers; nothing else sets it.
const timeout = process.env.PORTAL_PARITY_CALL_TIMEOUT ? Number(process.env.PORTAL_PARITY_CALL_TIMEOUT) * 1000 : undefined;
const environments = config.environments_command ? new Environments(config.environments_command, { stopCommand: config.environments_stop_command ?? null }) : null;
// The flip: Bun owns the agent's link on the loopback `/gateway`, the hub behind it, and the routes that need it (flip.ts).
const bun = flip({ data: config.data, origin: config.origin, code: config.code ?? "", contact: config.contact ?? "", home: config.home, githubUser: config.github_user, hermes: config.hermes, agent: config.agent }, store, {
  clock: parityClock(), callTimeoutMs: timeout, onStale: () => process.exit(0), environments,
});
const link = bun.agent;
const db = new Database(join(config.data, "portal.db"), { readwrite: true, create: false });
db.run("PRAGMA busy_timeout=5000");
const clock = parityClock();
const cert = config.android_cert_sha256 ?? undefined;
// Sign-in and registration share one table of pending ceremonies, as in Python.
// The routes keep their own store, as they did beside the flip.
const routeStore = new Store(join(config.data, "portal.db"), { clock });
const ceremonies = new Ceremonies(clock ?? (() => Date.now() / 1000));
const native = portal(portalOrigin(config.origin), {
  ...loginRoutes(db, config.origin, cert, clock, ceremonies),
  ...signupRoutes(routeStore, portalOrigin(config.origin), ceremonies, cert),
  ...accountRoutes(routeStore, portalOrigin(config.origin), {
    data: config.data, androidCert: cert, androidReleaseDir: config.android_release_dir || undefined, desktopReleaseDir: config.desktop_release_dir || undefined,
  }),
  ...secretsRoutes(routeStore, portalOrigin(config.origin), link.call),
  ...voiceRoutes(routeStore, portalOrigin(config.origin), config.data, link),
  ...agentRoutes(routeStore, portalOrigin(config.origin), link.call),
  ...mcpRoutes(routeStore, portalOrigin(config.origin), link.call),
  ...servicesRoutes(routeStore, portalOrigin(config.origin), {
    environments,
    releaseUpdate: new ReleaseUpdate(),
    call: link.call,
    // serve.py: the agent's home is the config's, else the folder holding the portal's data.
    offline: new Offline(() => config.home || dirname(config.data)),
  }),
  ...providersRoutes(routeStore, portalOrigin(config.origin), link.call),
  ...bun.routes,
  // Last: its /{path:.*} takes whatever no route above names, as in Python's route order.
  ...staticRoutes(routeStore, portalOrigin(config.origin), {
    webRoot: config.web_root ?? fileURLToPath(new URL("../web-dist", import.meta.url)),
    androidReleaseDir: config.android_release_dir || undefined,
    desktopReleaseDir: config.desktop_release_dir || undefined,
  }),
});
/** serve.py's `listen`: waits up to two minutes while an older server hands over the port. */
async function listen(start: () => unknown, at: number) {
  for (let waited = 0; ; waited += 2) {
    try {
      return start();
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
      if (waited >= 120) throw new Error(`portal: 127.0.0.1:${at} stays taken; another server is running`, { cause: error });
      console.error(`portal: 127.0.0.1:${at} is taken; waiting`);
      await Bun.sleep(2000);
    }
  }
}
await listen(() => front(port, native), port);
await listen(() => bun.serveLocal(port + 1), port + 1);
// What serve.py writes once it listens: where the agent dials, and a setup link while no passkey is registered.
writeFileSync(join(config.data, "local-url"), `${config.local_url || `http://127.0.0.1:${port + 1}`}\n`);
if (!store.hasCredentials()) {
  const setupLink = join(config.data, "setup-link");
  writeFileSync(setupLink, `${config.origin}/#setup=${store.newSetupLink()}\n`);
  chmodSync(setupLink, 0o600);
  console.error(`portal: no passkey yet; a setup link is in ${setupLink}`);
}
console.log(`http://127.0.0.1:${port}`);
