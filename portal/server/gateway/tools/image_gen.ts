import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { z } from "zod";
import type { AuthLoader, Credential } from "../../../../agent/src/providers/auth.ts";
import { readSse } from "../../../../agent/src/providers/http.ts";
import { CODEX_BASE_URL, openWithRefresh, responsesHeaders } from "../../../../agent/src/providers/openai.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { expandPath } from "../../../../agent/src/tools/shared.ts";
import { sniffImageType } from "../../../../agent/src/tools/vision.ts";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Reference = { mimeType: string; bytes: Uint8Array };

export type ImageGenDeps = {
  rootHome: string;
  env?: Record<string, string | undefined>;
  auth: AuthLoader;
  config?: Record<string, unknown>;
  fetch?: Fetch;
};

/** Subscriptions first, so an image only costs money when neither is signed in or a paid provider was chosen. */
const PROVIDERS = ["openai-codex", "antigravity", "openai", "gemini", "openrouter"] as const;
type Provider = (typeof PROVIDERS)[number];

function known(value: unknown): value is Provider {
  return PROVIDERS.includes(value as Provider);
}

/** For the subscriptions this is the chat model that calls the image tool; they pick the image model themselves. */
const DEFAULT_MODELS: Record<Provider, string> = {
  "openai-codex": "gpt-6.3-astra",
  antigravity: "gemini-4-neon-high",
  openai: "gpt-image-1",
  gemini: "gemini-2.5-flash-image",
  openrouter: "google/gemini-2.5-flash-image",
};

async function failure(res: Response, provider: string): Promise<Error> {
  const body = await res.text().catch(() => "");
  return new Error(`${provider} image generation failed: HTTP ${res.status} ${body.slice(0, 500)}`);
}

async function viaOpenAI(f: Fetch, key: string, model: string, prompt: string, size: string, refs: Reference[]): Promise<Uint8Array> {
  let res: Response;
  if (refs.length > 0) {
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", prompt);
    form.set("size", size);
    for (const [i, ref] of refs.entries()) {
      form.append("image[]", new Blob([Buffer.from(ref.bytes)], { type: ref.mimeType }), `ref-${i}.png`);
    }
    res = await f("https://api.openai.com/v1/images/edits", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  } else {
    res = await f("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt, size, n: 1 }),
    });
  }
  if (!res.ok) throw await failure(res, "OpenAI");
  const body = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
  const first = body.data?.[0];
  if (first?.b64_json) return Buffer.from(first.b64_json, "base64");
  if (first?.url) return new Uint8Array(await (await f(first.url)).arrayBuffer());
  throw new Error("OpenAI returned no image");
}

async function viaGemini(f: Fetch, key: string, model: string, prompt: string, refs: Reference[]): Promise<Uint8Array> {
  const parts: unknown[] = [{ text: prompt }, ...refs.map((r) => ({ inlineData: { mimeType: r.mimeType, data: Buffer.from(r.bytes).toString("base64") } }))];
  const res = await f(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseModalities: ["IMAGE", "TEXT"] } }),
  });
  if (!res.ok) throw await failure(res, "Gemini");
  const body = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data: string } }> } }> };
  const data = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
  if (!data) throw new Error("Gemini returned no image");
  return Buffer.from(data, "base64");
}

async function viaOpenRouter(f: Fetch, key: string, model: string, prompt: string, refs: Reference[]): Promise<Uint8Array> {
  const content: unknown[] = [
    { type: "text", text: prompt },
    ...refs.map((r) => ({ type: "image_url", image_url: { url: `data:${r.mimeType};base64,${Buffer.from(r.bytes).toString("base64")}` } })),
  ];
  const res = await f("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, modalities: ["image", "text"], messages: [{ role: "user", content }] }),
  });
  if (!res.ok) throw await failure(res, "OpenRouter");
  const body = (await res.json()) as { choices?: Array<{ message?: { images?: Array<{ image_url?: { url?: string } }> } }> };
  const url = body.choices?.[0]?.message?.images?.[0]?.image_url?.url;
  if (!url) throw new Error("OpenRouter returned no image");
  if (url.startsWith("data:")) return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  return new Uint8Array(await (await f(url)).arrayBuffer());
}

async function viaCodex(f: Fetch, auth: AuthLoader, model: string, prompt: string, size: string, refs: Reference[], signal: AbortSignal): Promise<Uint8Array> {
  const content = [
    { type: "input_text", text: prompt },
    ...refs.map((r) => ({ type: "input_image", image_url: `data:${r.mimeType};base64,${Buffer.from(r.bytes).toString("base64")}` })),
  ];
  const credentials = { get: () => auth.resolve("openai-codex"), refresh: () => auth.refresh("openai-codex") };
  const res = await openWithRefresh(f, "ChatGPT image generation", `${CODEX_BASE_URL}/responses`, credentials, (cred) => ({
    ...responsesHeaders(cred, true), accept: "text/event-stream",
  }), {
    model, stream: true, store: false, instructions: "", input: [{ role: "user", content }],
    tools: [{ type: "image_generation", size, output_format: "png" }], tool_choice: { type: "image_generation" },
  }, signal);
  for await (const { data } of readSse(res.body)) {
    if (!data.startsWith("{")) continue;
    const event = JSON.parse(data) as {
      type: string; message?: string; item?: { type: string; result?: string }; response?: { error?: { message?: string } };
    };
    if (event.type === "response.failed" || event.type === "error") {
      throw new Error(`ChatGPT image generation failed: ${event.response?.error?.message ?? event.message ?? "unknown error"}`);
    }
    if (event.item?.type === "image_generation_call" && event.item.result) return Buffer.from(event.item.result, "base64");
  }
  throw new Error("ChatGPT returned no image");
}

const AGY_AGENT = "nako-image";
const agyAgent = `---
name: ${AGY_AGENT}
description: Makes one image
mainAgent: true
subagent: false
inheritMcp: false
excludeDefaultComponents: true
tools: [generate_image]
---
# Instructions
Call generate_image exactly once for the request, passing every listed reference image in order, then stop.
`;

/** Antigravity's own image tool, run by an agent that has no other tool. It saves into the conversation's folder. */
async function viaAntigravity(command: string, env: Record<string, string | undefined>, model: string, prompt: string, size: string, refs: Reference[], signal: AbortSignal): Promise<Uint8Array> {
  const cwd = mkdtempSync(join(tmpdir(), "nako-agy-image-"));
  try {
    mkdirSync(join(cwd, ".agents", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".agents", "agents", `${AGY_AGENT}.md`), agyAgent);
    const paths = refs.map((ref, i) => {
      const path = join(cwd, `reference-${i + 1}.${ref.mimeType.split("/")[1]}`);
      writeFileSync(path, ref.bytes);
      return path;
    });
    const request = [prompt, ...(size === "auto" ? [] : [`Size: ${size}`]), ...(paths.length ? [`Reference images:\n${paths.join("\n")}`] : [])].join("\n\n");
    const proc = Bun.spawn([command, "--no-server", "--disable-slash-commands", "--agent", AGY_AGENT, "--model", model, "--output-format", "stream-json", "-p", request], {
      cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal,
    });
    let conversation = "";
    let answer = "no answer";
    for await (const line of createInterface({ input: Readable.from(proc.stdout as AsyncIterable<Uint8Array>) })) {
      if (!line.startsWith("{")) continue;
      const event = JSON.parse(line) as {
        event: string; conversation_id?: string; result?: { response?: string; error?: string };
      };
      if (event.event === "init") conversation = event.conversation_id ?? "";
      if (event.event === "result") answer = event.result?.error || event.result?.response?.trim() || answer;
    }
    await proc.exited;
    signal.throwIfAborted();
    const folder = join(env.HOME ?? homedir(), ".gemini", "antigravity-cli", "brain", conversation);
    const image = conversation && existsSync(folder) && readdirSync(folder).find((name) => /\.(png|jpe?g|webp)$/.test(name));
    if (!image) throw new Error(`Antigravity returned no image: ${answer.slice(0, 500)}`);
    return readFileSync(join(folder, image));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function slug(text: string): string {
  return text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "").slice(0, 40) || "image";
}

type Pick = { provider: Provider; credential: Credential; model: string; insteadOf?: Provider };

/** The asked-for provider when it is set up here, otherwise the first that is. */
function pickProvider(deps: ImageGenDeps, args: { provider?: Provider; model?: string }): Pick | null {
  const cfg = deps.config ?? {};
  // A configured name this tool doesn't know (a chat provider, say) is no preference at all.
  const configured = known(cfg.provider) ? cfg.provider : undefined;
  const wanted = args.provider ?? configured;
  const provider = wanted && deps.auth.peek(wanted) ? wanted : PROVIDERS.find((p) => deps.auth.peek(p));
  const credential = provider && deps.auth.peek(provider);
  if (!provider || !credential) return null;
  const fellBack = wanted !== undefined && provider !== wanted;
  // A model named for the provider that was asked for means nothing to another one.
  const model = (fellBack ? undefined : args.model) ?? (provider === configured && typeof cfg.model === "string" ? cfg.model : DEFAULT_MODELS[provider]);
  return { provider, credential, model, ...(fellBack ? { insteadOf: wanted } : {}) };
}

function generate(deps: ImageGenDeps, f: Fetch, { provider, credential, model }: Pick, prompt: string, size: string, refs: Reference[], signal: AbortSignal): Promise<Uint8Array> {
  if (credential.kind === "cli") return viaAntigravity(credential.command, deps.env ?? process.env, model, prompt, size, refs, signal);
  if (credential.kind === "oauth") return viaCodex(f, deps.auth, model, prompt, size, refs, signal);
  if (provider === "openai") return viaOpenAI(f, credential.apiKey, model, prompt, size, refs);
  if (provider === "gemini") return viaGemini(f, credential.apiKey, model, prompt, refs);
  return viaOpenRouter(f, credential.apiKey, model, prompt, refs);
}

export function createImageGenTools(deps: ImageGenDeps): RegisteredTool[] {
  const f: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  return [
    defineTool({
      name: "image_generate",
      description:
        "Generate an image from a prompt (optionally editing/using reference images) and save it in the images/ directory. Uses the ChatGPT subscription (openai-codex) or Antigravity's Nano Banana (antigravity) when signed in; openai, gemini and openrouter are paid API keys. Leave provider and model out unless asked for one. Returns the file path.",
      parameters: z.object({
        prompt: z.string().min(1),
        provider: z.enum(PROVIDERS).optional(),
        model: z.string().optional(),
        size: z.string().regex(/^\d+x\d+$|^auto$/).default("1024x1024"),
        reference_images: z.array(z.string()).max(8).default([]),
        output_path: z.string().optional(),
      }),
      execute: async (args, ctx) => {
        const pick = pickProvider(deps, args);
        if (!pick) return { error: "No image provider configured: sign in to ChatGPT or Antigravity, or set OPENAI_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY" };
        const { provider, model, insteadOf } = pick;
        const refs: Reference[] = [];
        for (const ref of args.reference_images) {
          const path = expandPath(ref, ctx.cwd);
          if (!existsSync(path)) return { error: `Reference image not found: ${path}` };
          const bytes = readFileSync(path);
          refs.push({ bytes, mimeType: sniffImageType(bytes) ?? "image/png" });
        }
        const timeout = AbortSignal.timeout(300_000);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
        const image = await generate(deps, f, pick, args.prompt, args.size, refs, signal);
        const mimeType = sniffImageType(image);
        const out = args.output_path
          ? expandPath(args.output_path, ctx.cwd)
          : join(deps.rootHome, "images", `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${slug(args.prompt)}.${mimeType === "image/jpeg" ? "jpg" : "png"}`);
        mkdirSync(join(out, ".."), { recursive: true });
        writeFileSync(out, image);
        return {
          path: out, provider, model, bytes: image.length, mime_type: mimeType ?? "application/octet-stream",
          ...(insteadOf ? { note: `${insteadOf} isn't set up here, so ${provider} made this image` } : {}),
        };
      },
    }),
  ];
}
