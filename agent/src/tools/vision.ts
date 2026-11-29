import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { defineTool, type ContentResult, type RegisteredTool } from "./registry.ts";
import { expandPath, which } from "./shared.ts";

const MAX_SIDE = 2000;
/** Safe ceiling below Anthropic's 5 MB base64 image limit (~3.37 MB raw). */
export const MAX_IMAGE_BASE64_BYTES = 4_500_000;

const FIT_ATTEMPTS: string[][] = [
  ["-background", "white", "-alpha", "remove", "-alpha", "off", "-quality", "85", "jpeg:-"],
  ["-resize", "1600x1600>", "-background", "white", "-alpha", "remove", "-alpha", "off", "-quality", "80", "jpeg:-"],
  ["-resize", "1200x1200>", "-background", "white", "-alpha", "remove", "-alpha", "off", "-quality", "75", "jpeg:-"],
  ["-resize", "800x800>", "-background", "white", "-alpha", "remove", "-alpha", "off", "-quality", "65", "jpeg:-"],
];

function base64Length(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4;
}

export type FittedImage = { mimeType: string; base64: string };

export function sniffImageType(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "image/webp";
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  return null;
}

async function loadImage(source: string, cwd: string, f: typeof fetch): Promise<Uint8Array> {
  if (source.startsWith("data:")) {
    const comma = source.indexOf(",");
    if (comma < 0) throw new Error("Malformed data: URL");
    const meta = source.slice(5, comma);
    const payload = source.slice(comma + 1);
    return meta.endsWith(";base64") ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload));
  }
  if (/^https?:\/\//i.test(source)) {
    const res = await f(source);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${source}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  const path = expandPath(source, cwd);
  if (!existsSync(path)) throw new Error(`Image not found: ${path}`);
  return readFileSync(path);
}

async function magick(args: string[], input: Uint8Array): Promise<Uint8Array> {
  const proc = Bun.spawn(["magick", "-", ...args], { stdin: input, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`ImageMagick failed: ${err.trim()}`);
  return new Uint8Array(out);
}

function magickSync(args: string[], input: Uint8Array): Uint8Array | null {
  const proc = Bun.spawnSync(["magick", "-", ...args], { stdin: input, stdout: "pipe", stderr: "pipe" });
  return proc.exitCode === 0 && proc.stdout.length > 0 ? new Uint8Array(proc.stdout) : null;
}

export async function fitImageForModel(bytes: Uint8Array, mimeType: string, maxBase64 = MAX_IMAGE_BASE64_BYTES): Promise<FittedImage | null> {
  if (base64Length(bytes.length) <= maxBase64 && mimeType !== "image/bmp") {
    return { mimeType, base64: Buffer.from(bytes).toString("base64") };
  }
  if (!which("magick")) return null;
  for (const args of FIT_ATTEMPTS) {
    try {
      const out = await magick(args, bytes);
      if (base64Length(out.length) <= maxBase64) {
        return { mimeType: "image/jpeg", base64: Buffer.from(out).toString("base64") };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function fitImageForModelSync(bytes: Uint8Array, mimeType: string, maxBase64 = MAX_IMAGE_BASE64_BYTES): FittedImage | null {
  if (base64Length(bytes.length) <= maxBase64 && mimeType !== "image/bmp") {
    return { mimeType, base64: Buffer.from(bytes).toString("base64") };
  }
  if (!which("magick")) return null;
  for (const args of FIT_ATTEMPTS) {
    const out = magickSync(args, bytes);
    if (!out) return null;
    if (base64Length(out.length) <= maxBase64) {
      return { mimeType: "image/jpeg", base64: Buffer.from(out).toString("base64") };
    }
  }
  return null;
}

async function dimensions(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  if (!which("magick")) return null;
  const out = new TextDecoder().decode(await magick(["-format", "%w %h", "info:"], bytes));
  const [w, h] = out.trim().split(" ").map(Number);
  return w && h ? { width: w, height: h } : null;
}

export function createVisionTools(deps: { fetch?: typeof fetch } = {}): RegisteredTool[] {
  const f = deps.fetch ?? fetch;
  return [
    defineTool({
      name: "vision_analyze",
      description:
        "Load an image (local path, http(s) URL or data: URL) into the conversation so you can see it. Optional region [x1,y1,x2,y2] crops in original pixels before downscaling.",
      parameters: z.object({
        image_url: z.string().min(1),
        question: z.string().default("Describe this image."),
        region: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).optional(),
      }),
      execute: async ({ image_url, question, region }, ctx): Promise<ContentResult | { error: string }> => {
        let bytes = await loadImage(image_url, ctx.cwd, f);
        let mimeType = sniffImageType(bytes);
        if (!mimeType) return { error: "Not a recognized image (png, jpeg, gif, webp, bmp)" };
        const original = await dimensions(bytes);
        if (region) {
          if (!which("magick")) return { error: "Cropping needs ImageMagick (magick) installed" };
          const [x1, y1, x2, y2] = region;
          if (x2 <= x1 || y2 <= y1) return { error: "region must be [x1, y1, x2, y2] with x2 > x1 and y2 > y1" };
          bytes = await magick(["-crop", `${x2 - x1}x${y2 - y1}+${x1}+${y1}`, "+repage", "png:-"], bytes);
          mimeType = "image/png";
        }
        const size = region ? await dimensions(bytes) : original;
        if (size && Math.max(size.width, size.height) > MAX_SIDE) {
          bytes = await magick(["-resize", `${MAX_SIDE}x${MAX_SIDE}>`, "png:-"], bytes);
          mimeType = "image/png";
        }
        const fitted = await fitImageForModel(bytes, mimeType);
        if (!fitted) return { error: "Image exceeds the 5MB API limit and could not be resized to fit." };
        const meta = [`source: ${image_url}`];
        if (original) meta.push(`original size: ${original.width}x${original.height}`);
        if (region) meta.push(`cropped to region ${region.join(",")}`);
        meta.push(`question: ${question}`);
        return {
          content: [
            { type: "text", text: meta.join("\n") },
            { type: "image", mimeType: fitted.mimeType, base64: fitted.base64 },
          ],
        };
      },
    }),
  ];
}
