import { expect, test } from "bun:test";
import { openRouterUsage } from "../src/providers/usage.ts";
import { ClaudeResets } from "../src/providers/claude-resets.ts";

test("Claude availability is cached; redemption verifies the chosen account grant again and invalidates the snapshot", async () => {
  const login = { key: "account", organizationId: "org-2", token: "test-token" };
  const grants = [
    { id: "fable", resets_left: 1, usable_now: false, gives_back_weekly: true },
    { id: "weekly", resets_left: 2, usable_now: true, type: "weekly" },
    { id: "older", resets_left: 1, usable_now: true, type: "weekly" },
    { id: "expired", resets_left: 4, usable_now: true, ends_at: "2000-01-01T00:00:00Z" },
  ];
  let reads = 0;
  let posts = 0;
  const resets = new ClaudeResets(async (url, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-token");
    expect(headers.get("user-agent")).toMatch(/^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/);
    if (init?.method === "POST") {
      expect(String(url)).toBe("https://api.anthropic.com/api/organizations/org-2/reset_rate_limits");
      expect(JSON.parse(String(init.body))).toMatchObject({ program: "cedar_ember", grant_id: "weekly", request_id: expect.any(String) });
      posts++;
      grants[1]!.resets_left--;
      return Response.json({ result: "reset" });
    }
    expect(String(url)).toBe("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1");
    reads++;
    return Response.json({ cedar_ember: { eligible: true, next_grant_id: "weekly", grants } });
  });
  const before = await resets.availability(login);
  expect(before).toMatchObject({ account: "account", available: 4, options: [
    { id: "weekly", available: 3, usable: true }, { id: "fable", available: 1, usable: false },
  ] });
  expect(await resets.availability(login)).toEqual(before);
  expect(reads).toBe(1);
  await expect(resets.redeem(login, "fable")).rejects.toThrow("no longer available");
  await expect(resets.redeem(login, "unknown")).rejects.toThrow("no longer available");
  expect(posts).toBe(0);
  expect(await resets.redeem(login, "weekly")).toMatchObject({ redeemed: true });
  expect((await resets.availability(login))?.available).toBe(3);
  expect(posts).toBe(1);
});

test("OpenRouter usage retains key spending when the credit endpoint requires a management key", async () => {
  const key = { kind: "api-key", apiKey: "test-key", source: "fixture" } as const;
  const fetchUsage = async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key.apiKey);
    return String(url).endsWith("/credits") ? new Response(null, { status: 403 })
      : Response.json({ data: { usage: 2.5, limit: 20, limit_remaining: 17.5 } });
  };
  expect((await openRouterUsage(key, fetchUsage)).note).toBe("Key allowance $17.50 of $20.00 remaining · Key spending $2.50 total");
});
