/** Owner settings routes: passkeys, greeting name, model picks, inbox, push, and app release feeds. */
import { createPrivateKey } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BadRequestError, isRecord, squash } from "../errors.ts";
import { httpError, json, jsonObject as object, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import { b64url } from "../webauthn.ts";

const ANDROID_PACKAGE = "moe.nakode.portal";
const ANDROID_APK_PATH = "/android/nako.apk";
const VERSION = /^\d+\.\d+\.\d+$/;
const DESKTOP_PLATFORM = /^(linux|windows|darwin)-(x86_64|aarch64)$/;
const DESKTOP_FILE = /^nako[\w.-]*\.(AppImage|exe|tar\.gz)$/;
const NAME_MAX = 40;

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

function sized(path: string, size: number) {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size === size;
  } catch {
    return false;
  }
}

function manifest(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export function androidRelease(dir: string | undefined) {
  if (!dir) return null;
  const found = manifest(join(dir, "android-release.json"));
  if (!found) return null;
  const { versionCode: code, versionName: name, sha256: sha, sizeBytes: size } = found;
  const valid = isInt(code) && code > 0 && typeof name === "string" && name !== ""
    && typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha) && isInt(size) && sized(join(dir, "nako.apk"), size);
  return valid ? { versionCode: code, versionName: name, sha256: sha, sizeBytes: size, apkUrl: ANDROID_APK_PATH } : null;
}

export function desktopRelease(dir: string | undefined) {
  if (!dir) return null;
  const found = manifest(join(dir, "desktop-release.json"));
  if (!found) return null;
  const { version, platforms } = found;
  if (typeof version !== "string" || !VERSION.test(version) || !isRecord(platforms)) return null;
  const files = new Map<string, [string, string]>();
  for (const [platform, entry] of Object.entries(platforms)) {
    if (!DESKTOP_PLATFORM.test(platform) || !isRecord(entry)) continue;
    const { file: name, signature, sizeBytes: size } = entry;
    if (typeof name !== "string" || !DESKTOP_FILE.test(name) || typeof signature !== "string" || !signature) continue;
    if (isInt(size) && sized(join(dir, name), size)) files.set(platform, [name, signature]);
  }
  return files.size ? { version, files } : null;
}

function vapidPublicKey(data: string) {
  const jwk = createPrivateKey(readFileSync(join(data, "vapid.pem"))).export({ format: "jwk" });
  return b64url(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]));
}

export type AccountConfig = { data: string; stateDb: StateDbPool; androidCert?: string; androidReleaseDir?: string; desktopReleaseDir?: string };

export function accountRoutes(store: Store, origin: Origin, { data, stateDb, androidCert, androidReleaseDir, desktopReleaseDir }: AccountConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const activeProfile = () => String(store.meta("profile", "default") || "default");
  let vapid: string | undefined;

  return {
    "GET /api/passkeys": (request) => {
      const current = signedIn(request);
      return json(store.credentials().map((c) => ({
        id: b64url(c.id), label: c.label, created_at: c.created_at, last_used_at: c.last_used_at, current: Buffer.from(c.id).equals(current),
      })));
    },
    "POST /api/me/name": async (request) => {
      signedIn(request);
      const body = object(await readJson(request));
      const name = Array.from(squash(typeof body.name === "string" ? body.name : "")).slice(0, NAME_MAX).join("");
      store.setMeta("name", name);
      return json({ name });
    },
    "GET /api/model-picks": async (request) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).modelPicks(activeProfile()));
    },
    "POST /api/model-picks/presets": async (request) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).putModelPreset(await readJson(request), activeProfile()));
    },
    "POST /api/model-picks/presets/{id}/remove": async (request, params) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).removeModelPreset(params.id, activeProfile()));
    },
    "POST /api/model-picks/favorites": async (request) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).toggleModelFavorite(await readJson(request), activeProfile()));
    },
    "GET /api/inbox": (request) => {
      signedIn(request);
      return json(store.inbox());
    },
    "GET /api/push/key": (request) => {
      signedIn(request);
      vapid ??= vapidPublicKey(data);
      return json({ key: vapid });
    },
    "POST /api/push/subscribe": async (request) => {
      signedIn(request);
      const body = object(await readJson(request));
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
      const keys = body.keys ?? {};
      if (!isRecord(keys)) throw new BadRequestError("keys is not an object");
      let scheme: string;
      try {
        scheme = new URL(endpoint).protocol.slice(0, -1);
      } catch {
        throw new BadRequestError("That isn't a push subscription");
      }
      if (scheme !== "https" || !keys.p256dh || !keys.auth) throw new BadRequestError("That isn't a push subscription");
      store.addPush(endpoint, { p256dh: String(keys.p256dh), auth: String(keys.auth) });
      return json({ ok: true });
    },
    "GET /api/android/release": (request) => {
      signedIn(request);
      const release = androidRelease(androidReleaseDir);
      if (!release) throw httpError(404);
      return json(release);
    },
    "GET /api/desktop/release": (request) => {
      signedIn(request);
      const release = desktopRelease(desktopReleaseDir);
      if (!release) throw httpError(404);
      const platforms = Object.fromEntries([...release.files].map(([platform, [name, signature]]) => [platform, { url: `${origin.origin}/desktop/${name}`, signature }]));
      return json({ version: release.version, platforms });
    },
    "GET /.well-known/assetlinks.json": () => {
      if (!androidCert) throw httpError(404);
      return json([{
        relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        target: { namespace: "android_app", package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: [androidCert] },
      }]);
    },
  };
}
