/** Runs the TypeScript agent process's link to the Portal against this address, for local_api.py: bun link_retry.ts <portal folder> <seconds>. Prints when it dialed. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../../portal/server/gateway/runtime.ts";
import { PortalLink } from "../../portal/server/gateway/transports/portal-link.ts";
const [portalDir, seconds] = process.argv.slice(2) as [string, string];
const runtime = new NakoRuntime({ rootHome: mkdtempSync(join(tmpdir(), "nako-link-")), database: await openDatabase(":memory:"), facade: createStubFacade() });
const link = new PortalLink(runtime, { portalDir }), dials: number[] = [], started = Date.now();
const target = link.target.bind(link);
link.target = () => { dials.push(Date.now() - started); return target(); };
link.start();
await Bun.sleep(Number(seconds) * 1000);
console.log(JSON.stringify({ dials, connected: link.connected }));
await link.stop();
process.exit(0);
