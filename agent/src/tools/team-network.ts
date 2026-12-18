import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { pinnedDestination } from "../providers/member-http.ts";

export type WorkNetwork = { checkAccess: () => Promise<void>; github?: (request: Request) => Promise<Response> };

// Both sockets are private to one guest. Never forward host HTTP headers, cookies or proxy settings.
export async function workspaceNetwork(access: WorkNetwork) {
  const dir = mkdtempSync("/tmp/work-egress-");
  const controller = new AbortController();
  const clients = new Set<Socket>();
  const tunnel = createServer(client => {
    clients.add(client);
    const close = () => client.destroy();
    client.setTimeout(60_000, close).on("error", close).once("close", () => clients.delete(client));
    client.once("data", async data => {
      try {
        // The guest relay waits for our ack before TLS. Reject partial/ambiguous targets.
        if (data.at(-1) !== 10) throw Error();
        const host = data.toString().slice(0, -1);
        if (data.length > 254 || !/^[a-z0-9.-]+$/i.test(host)) throw Error();
        await access.checkAccess();
        const { url } = await pinnedDestination(`https://${host}`, controller.signal);
        if (client.destroyed || controller.signal.aborted) return close();
        const upstream = connect(443, url.hostname.replace(/^\[|\]$/g, ""));
        client.once("close", () => upstream.destroy());
        upstream.once("error", close).once("close", close).once("connect", () => {
          client.write("OK");
          upstream.pipe(client).pipe(upstream);
        });
      } catch { close(); }
    });
  });
  tunnel.maxConnections = 32;
  let github: Bun.Server<undefined> | undefined;
  function shutdown() {
    controller.abort();
    for (const client of clients) client.destroy();
    tunnel.close();
    void github?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    await new Promise<void>((resolve, reject) => tunnel.once("error", reject).listen(join(dir, "https"), resolve));
    let active = 0;
    github = Bun.serve({
      unix: join(dir, "github"), development: false, maxRequestBodySize: 2 * 1024 ** 2,
      async fetch(request) {
        if (!access.github || active >= 8) return new Response(null, { status: 403 });
        active++;
        try {
          await access.checkAccess();
          return await access.github(request);
        } catch { return new Response(null, { status: 403 }); }
        finally { active--; }
      },
    });
    return { dir, close: shutdown };
  } catch (error) {
    shutdown();
    throw error;
  }
}
