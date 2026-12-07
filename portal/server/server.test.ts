import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "./errors.ts";
import { Hub } from "./hub/hub.ts";
import { portal, portalOrigin } from "./reply.ts";
import { messageRoutes } from "./routes/messages.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { Store } from "./store/store.ts";
import { mediaPaths } from "./transcript/media.ts";
import { openedMessages, preview, splitSignOff } from "./transcript/transcript.ts";

test("transcript projections strip signoff, quiet replies, and fenced code media examples", () => {
  expect(splitSignOff("All done.\n\n<signoff>shipped it</signoff>")).toEqual(["All done.", "shipped it"]);
  expect(mediaPaths("Here:\nMEDIA:/tmp/out.png\n```\nMEDIA:/tmp/example.png\n```")).toEqual(["/tmp/out.png"]);
  expect(preview("## Heading\nMEDIA:/tmp/a.png\n**bold** [link](https://x.test)\n<signoff>ok</signoff>")).toBe("Heading bold link");

  const opened = openedMessages([
    { role: "user", text: "notice", display_kind: "hidden" },
    { role: "assistant", text: "NO_REPLY" },
    { role: "user", text: "hello" },
    { role: "assistant", text: "hi!\n<signoff>wave</signoff>" },
  ]) as Array<Record<string, unknown>>;
  expect(opened).toHaveLength(2);
  expect(opened[1]?.text).toBe("hi!");
  expect(opened[1]?.ended).toBe(true);
});

test("portal origin guard, message uploads, and secret redaction on write failures work end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-routes-"));
  const store = new Store(join(dir, "portal.db"));
  const origin = portalOrigin("https://portal.example.test");
  try {
    const passkey = new Uint8Array([1, 2, 3]);
    store.addCredential(passkey, new Uint8Array([4, 5]), 0, "dev");
    const token = store.startLogin(passkey);

    const sent: unknown[] = [];
    const hub = new Hub(async (method, ...args) => {
      if (method === "secrets") return [];
      if (method === "set_secret") throw new BadRequestError(`bad value ${String(args[1])}`);
      if (method === "new_thread") return "sess-1";
      if (method === "chat_of") return "chat-1";
      if (method === "inbound") {
        sent.push(args);
        return { delivery: "started", id: "m1" };
      }
      return null;
    });

    const app = portal(origin, {
      ...secretsRoutes(store, origin, hub),
      ...messageRoutes(store, origin, hub),
    });

    // Cross-origin POST is rejected before hitting handlers.
    const badOrigin = await app(new Request("http://127.0.0.1/api/secrets/FOO", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: "https://evil.example.test", Cookie: `__Host-portal=${token}` },
      body: JSON.stringify({ value: "top-secret-value" }),
    }));
    expect(badOrigin.status).toBe(403);

    // Rejected secret value is redacted in the 400 error body.
    const redacted = await app(new Request("http://127.0.0.1/api/secrets/FOO", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: origin.origin, Cookie: `__Host-portal=${token}` },
      body: JSON.stringify({ value: "top-secret-value" }),
    }));
    expect(redacted.status).toBe(400);
    const errBody = await redacted.json() as { error: string };
    expect(errBody.error).not.toContain("top-secret-value");
    expect(errBody.error).toContain("[redacted]");

    // Multipart message upload reaches Hub.create with file bytes intact.
    const form = new FormData();
    form.set("text", "check this");
    form.append("file", new File([new Uint8Array([7, 8, 9])], "pic.png", { type: "image/png" }));
    const created = await app(new Request("http://127.0.0.1/api/sessions", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: origin.origin, Cookie: `__Host-portal=${token}` },
      body: form,
    }));
    expect(created.status).toBe(200);
    expect(sent).toHaveLength(1);
    const [, body, files] = sent[0] as [string, string, Array<{ filename: string; data: Uint8Array }>];
    expect(body).toBe("check this");
    expect(files[0]?.filename).toBe("pic.png");
    expect([...files[0]!.data]).toEqual([7, 8, 9]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
