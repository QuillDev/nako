import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createPortal } from "./app.ts";
import { front } from "./front.ts";
import { Store } from "./store/store.ts";

const [configPath, portArg] = process.argv.slice(2);
if (!configPath || !portArg) throw new Error("Usage: bun portal/server/front-main.ts <server.json> <port>");

const config = z.object({
  data: z.string(),
  origin: z.url(),
  android_cert_sha256: z.string().nullish(),
  android_release_dir: z.string().nullish(),
  desktop_release_dir: z.string().nullish(),
  home: z.string().nullish(),
  environments_command: z.string().nullish(),
  environments_stop_command: z.string().nullish(),
  hex_command: z.union([z.string(), z.array(z.string())]).nullish(),
  web_root: z.string().nullish(),
  contact: z.string().nullish(),
  hermes: z.array(z.string()).nullish(),
  agent: z.string().nullish(),
  local_url: z.string().nullish(),
}).parse(await Bun.file(configPath).json());

const port = z.coerce.number().int().min(1).max(65534).parse(portArg);
const store = new Store(join(config.data, "portal.db"));

const app = createPortal({
  data: config.data,
  origin: config.origin,
  contact: config.contact ?? "",
  home: config.home,
  webRoot: config.web_root,
  androidCert: config.android_cert_sha256,
  androidReleaseDir: config.android_release_dir,
  desktopReleaseDir: config.desktop_release_dir,
  environmentsCommand: config.environments_command,
  environmentsStopCommand: config.environments_stop_command,
  hexCommand: config.hex_command,
  hermes: config.hermes,
  agent: config.agent,
}, store);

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

await listen(() => front(port, app.handler), port);
await listen(() => app.serveLocal(port + 1), port + 1);

writeFileSync(join(config.data, "local-url"), `${config.local_url || `http://127.0.0.1:${port + 1}`}\n`);
if (!store.hasCredentials()) {
  const setupLink = join(config.data, "setup-link");
  writeFileSync(setupLink, `${config.origin}/#setup=${store.newSetupLink()}\n`);
  chmodSync(setupLink, 0o600);
  console.error(`portal: no passkey yet; a setup link is in ${setupLink}`);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void app.dictation.close().finally(() => process.exit(0));
  });
}
console.log(`http://127.0.0.1:${port}`);
