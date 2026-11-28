import { Database } from "bun:sqlite";
import { createServer, request } from "node:http";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { GatewayState } from "./pool.ts";

type Endpoint = { socket: string; token: string };
const endpointFile = (root: string) => join(root, "gateway-control.json");

/** A separate local DB holds a kernel-released lock without locking session storage. */
export function lockSupervisor(root: string): () => void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = new Database(join(root, "gateway-supervisor.lock"), { create: true });
  try { lock.run("BEGIN EXCLUSIVE"); }
  catch (error) { lock.close(); throw new Error("A gateway supervisor already owns this home", { cause: error }); }
  return () => lock.close();
}

/** Only a local release launcher holding the private credential can select executable code. */
export async function serveHandoffs(root: string, promote: (directory: string) => Promise<GatewayState>) {
  const id = randomUUID();
  const socket = process.platform === "win32" ? "\\\\.\\pipe\\nako-" + id : join(root, "gateway-" + process.pid + ".sock");
  const token = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/handoff" || req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end(); return;
    }
    try {
      let directory = "";
      for await (const chunk of req) {
        directory += chunk.toString();
        if (directory.length > 4096) throw new Error("Invalid gateway directory");
      }
      res.end(JSON.stringify(await promote(directory)));
    } catch (error) { res.writeHead(400).end(error instanceof Error ? error.message : String(error)); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  if (process.platform !== "win32") chmodSync(socket, 0o600);
  const path = endpointFile(root);
  const tmp = path + "." + id;
  writeFileSync(tmp, JSON.stringify({ socket, token }), { mode: 0o600 });
  renameSync(tmp, path);
  return { close: async () => {
    if ((JSON.parse(readFileSync(path, "utf8")) as Endpoint).token === token) unlinkSync(path);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}

async function readEndpoint(root: string, wait: boolean): Promise<Endpoint> {
  const deadline = Date.now() + (wait ? 30_000 : 0);
  for (;;) {
    try { return JSON.parse(readFileSync(endpointFile(root), "utf8")) as Endpoint; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

export async function handoffCommand(root: string, directory: string, wait = false): Promise<GatewayState> {
  const endpoint = await readEndpoint(root, wait);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: endpoint.socket, path: "/handoff", method: "POST",
      headers: { authorization: "Bearer " + endpoint.token } }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        if (res.statusCode !== 200) { reject(new Error(body || "Gateway promotion failed")); return; }
        try { resolve(JSON.parse(body) as GatewayState); } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(directory);
  });
}
