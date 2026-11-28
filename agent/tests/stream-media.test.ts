import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/database.ts";
import type { SessionRow } from "../src/db/schemas.ts";
import { NakoRuntime } from "../src/runtime.ts";
import { DiscordTransport } from "../src/transports/discord.ts";
import { SlackTransport } from "../src/transports/slack.ts";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const settle = () => new Promise((r) => setTimeout(r, 50));

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "stream-media-"));
  dirs.push(dir);
  const img = join(dir, "shot.png");
  writeFileSync(img, PNG_1X1);
  const runtime = new NakoRuntime({ rootHome: dir, database: await openDatabase(join(dir, "state.db")) });
  return { img, runtime };
}

describe("a finished chat reply with a MEDIA line", () => {
  test("Slack posts the reply once as text plus the uploaded file", async () => {
    const { img, runtime } = await setup();
    const calls: Array<{ method: string; text?: string }> = [];
    const slack = new SlackTransport(runtime, {
      botToken: "xoxb",
      appToken: "xapp",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("upload-target")) return new Response("ok");
        const method = u.split("/").pop()!;
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
        calls.push({ method, ...(body.text !== undefined ? { text: body.text } : {}) });
        if (method === "files.getUploadURLExternal") {
          return Response.json({ ok: true, upload_url: "https://files.slack.test/upload-target", file_id: "F1" });
        }
        return Response.json({ ok: true, ts: "2.2" });
      }) as unknown as typeof fetch,
    });
    try {
      const sink = slack.resumeSink("C1:1.1");
      await sink.text?.("here");
      await settle();
      await sink.finished?.({} as SessionRow, { text: `here it is\nMEDIA:${img}`, outcome: "success" });
      await settle();
      expect(calls).toEqual([
        { method: "chat.postMessage", text: "here it is" },
        { method: "files.getUploadURLExternal" },
        { method: "files.completeUploadExternal" },
      ]);
    } finally {
      await runtime.close();
    }
  });

  test("Discord replaces the streamed text with the reply and uploads the file", async () => {
    const { img, runtime } = await setup();
    const calls: Array<{ method: string; content?: string; hasFile: boolean }> = [];
    const discord = new DiscordTransport(runtime, {
      token: "tok",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const isForm = init?.body instanceof FormData;
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { content?: string }) : {};
        if (!String(url).endsWith("/typing")) calls.push({ method: init?.method ?? "GET", content: body.content, hasFile: isForm });
        return Response.json({ id: "m1" });
      }) as unknown as typeof fetch,
    });
    try {
      const sink = discord.resumeSink("ch1");
      await sink.text?.("here");
      await settle();
      await sink.finished?.({} as SessionRow, { text: `here it is\nMEDIA:${img}`, outcome: "success" });
      await settle();
      expect(calls).toEqual([
        { method: "POST", content: "here", hasFile: false },
        { method: "PATCH", content: "here it is", hasFile: false },
        { method: "POST", content: undefined, hasFile: true },
      ]);
    } finally {
      await runtime.close();
    }
  });
});
