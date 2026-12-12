import { join } from "node:path";
import { readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { DesktopManager, type DesktopStatus } from "../desktops/manager.ts";
import { desktopsConfig } from "../desktops/reaper.ts";
import { defineTool, type ContentResult, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { scratchDir } from "../../../../agent/src/tools/shared.ts";

const shown = (s: DesktopStatus) => ({
  name: s.name,
  state: s.state,
  viewer: s.viewer,
  cdp: s.cdp,
  display: s.display === null ? null : `:${s.display}`,
  owner: s.owner,
  since: s.since,
});

export function createDesktopTools(deps: { profileHome: string; rootHome: string; config: () => AppConfig | undefined | Promise<AppConfig | undefined> }): RegisteredTool[] {
  const manager = async () => new DesktopManager(desktopsConfig(await deps.config()), deps.rootHome);
  return [
    defineTool({
      name: "desktop",
      description:
        "Virtual desktops with a real Chrome (for sites that block headless browsers, or when the user must watch or type something live). open: create or start one owned by this chat; returns its viewer link for the user and its CDP url. Drive its Chrome with browser_exec(desktop=name). screenshot: the whole screen, popups included. release: stop and delete it when done. stop: stop but keep its Chrome profile. list / info. A chat's desktops close on their own once the chat ends or sits idle; desktops nobody owns stay until stopped or deleted.",
      parameters: z.object({
        action: z.enum(["open", "info", "list", "screenshot", "stop", "release"]),
        name: z.string().optional(),
      }),
      execute: async ({ action, name }, ctx): Promise<unknown> => {
        const m = await manager();
        if (action === "list") return { desktops: (await m.statuses()).map(shown) };
        if (!name) return { error: `${action} needs a desktop name` };
        const existing = m.read(name);
        if (action === "open") {
          const opened = await m.open(name, existing ? existing.owner : ctx.sessionId);
          return { ...shown(opened), note: opened.state === "running" ? undefined : "Chrome hasn't opened its CDP port yet; retry info in a few seconds" };
        }
        if (!existing) return { error: `no desktop ${name}` };
        if (action === "info") return shown(await m.status(existing));
        if (action === "stop") {
          await m.stop(name);
          return { stopped: name };
        }
        if (action === "release") {
          if (!existing.owner) return { error: `${name} isn't owned by a chat; delete it from settings or the CLI` };
          await m.purge(name);
          return { released: name };
        }
        m.touch(name);
        const out = join(scratchDir(deps.profileHome), `desktop-${name}-${Date.now()}.png`);
        await m.screenshot(name, out);
        const png = readFileSync(out);
        rmSync(out, { force: true });
        const result: ContentResult = { content: [{ type: "image", mimeType: "image/png", base64: png.toString("base64") }] };
        return result;
      },
    }),
  ];
}
