import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "./registry.ts";
import { expandPath } from "./shared.ts";
import { sniffImageType } from "./vision.ts";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Provider = "openai" | "gemini" | "openrouter";
type Reference = { mimeType: string; bytes: Uint8Array };

export type ImageGenDeps = {
  profileHome: string;
  env?: Record<string, string | undefined>;
  config?: Record<string, unknown>;
  fetch?: Fetch;
};

const DEFAULT_MODELS: Record<Provider, string> = {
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

function slug(text: string): string {
  return text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "").slice(0, 40) || "image";
}

export function createImageGenTools(deps: ImageGenDeps): RegisteredTool[] {
  const f: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  return [
    defineTool({
      name: "image_generate",
      description:
        "Generate an image from a prompt (optionally editing/using reference images) with OpenAI, Gemini or OpenRouter, and save it as a PNG under the profile's images/ directory. Returns the file path.",
      parameters: z.object({
        prompt: z.string().min(1),
        provider: z.enum(["openai", "gemini", "openrouter"]).optional(),
        model: z.string().optional(),
        size: z.string().regex(/^\d+x\d+$|^auto$/).default("1024x1024"),
        reference_images: z.array(z.string()).max(8).default([]),
        output_path: z.string().optional(),
      }),
      execute: async (args, ctx) => {
        const env = deps.env ?? process.env;
        const cfg = deps.config ?? {};
        const keys: Record<Provider, string | undefined> = {
          openai: env.OPENAI_API_KEY,
          gemini: env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY,
          openrouter: env.OPENROUTER_API_KEY,
        };
        const configured = typeof cfg.provider === "string" ? (cfg.provider as Provider) : undefined;
        const provider = args.provider ?? configured ?? (["openai", "gemini", "openrouter"] as const).find((p) => keys[p]);
        if (!provider) return { error: "No image provider configured: set OPENAI_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY" };
        const key = keys[provider];
        if (!key) return { error: `No API key for ${provider}` };
        const model = args.model ?? (provider === configured && typeof cfg.model === "string" ? cfg.model : DEFAULT_MODELS[provider]);
        const refs: Reference[] = [];
        for (const ref of args.reference_images) {
          const path = expandPath(ref, ctx.cwd);
          if (!existsSync(path)) return { error: `Reference image not found: ${path}` };
          const bytes = readFileSync(path);
          refs.push({ bytes, mimeType: sniffImageType(bytes) ?? "image/png" });
        }
        const png =
          provider === "openai"
            ? await viaOpenAI(f, key, model, args.prompt, args.size, refs)
            : provider === "gemini"
              ? await viaGemini(f, key, model, args.prompt, refs)
              : await viaOpenRouter(f, key, model, args.prompt, refs);
        const out = args.output_path
          ? expandPath(args.output_path, ctx.cwd)
          : join(deps.profileHome, "images", `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${slug(args.prompt)}.png`);
        mkdirSync(join(out, ".."), { recursive: true });
        writeFileSync(out, png);
        return { path: out, provider, model, bytes: png.length, mime_type: sniffImageType(png) ?? "application/octet-stream" };
      },
    }),
  ];
}
