/**
 * The owner's own settings, answering as server.py does: the passkey list, the greeting name,
 * model picks, the inbox, push subscriptions and the Android asset links. Each touches only the
 * portal's store and config, never the agent.
 */
import { createPrivateKey } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDict, loads, PyValueError } from "../pyjson.ts";
import { httpError, json, readJson, requireLogin, urlsplit, type Handler, type Origin } from "../reply.ts";
import { PyFloat, pyGet, pySlice, pyStr, pyTruthy, squash } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { b64url } from "../webauthn.ts";

const ANDROID_PACKAGE = "moe.nakode.portal";
const ANDROID_APK_PATH = "/android/nako.apk";
// Python's re: \d and \w take any Unicode digit or word character, and $ also matches before a final newline.
const VERSION = /^\p{Nd}+\.\p{Nd}+\.\p{Nd}+\n?$/u;
const DESKTOP_PLATFORM = /^(linux|windows|darwin)-(x86_64|aarch64)\n?$/;
const DESKTOP_FILE = /^nako[\p{L}\p{N}_.-]*\.(AppImage|exe|tar\.gz)\n?$/u;
const NAME_MAX = 40;

/** A REAL column as Python reads it: always a float, so 1700000000.0 keeps its ".0". */
const real = (value: number | null) => (value !== null && Number.isInteger(value) ? new PyFloat(value) : value);

/** `body.get(...)` on JSON that isn't an object is an AttributeError in Python: a 500. */
function object(body: unknown) {
  if (!isDict(body)) throw new TypeError("body is not an object");
  return body;
}

/** isinstance(value, int), where a bool is an int too. */
const isInt = (value: unknown) => typeof value === "boolean" || typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));

/** `path.is_file() and path.stat().st_size == size` */
function sized(path: string, size: unknown) {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size === Number(size);
  } catch {
    return false;
  }
}

/**
 * `json.loads(path.read_text())` as a dict, or null where Python's except (OSError, ValueError,
 * TypeError) gives up. A RecursionError isn't in that list: it stays a 500. A missing key (Python's
 * KeyError) reads as undefined, which every caller's type checks then refuse.
 */
function manifest(path: string) {
  let value;
  try {
    value = loads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)), true);
  } catch (error) {
    if (error instanceof PyValueError || error instanceof TypeError || (error as { code?: string }).code) return null;
    throw error;
  }
  if (!(value instanceof Map)) return null;
  return value as Map<string, unknown>;
}

/** `_published_release`: the Android release CI published, or null when anything about it is off. */
export function androidRelease(dir: string | undefined) {
  if (!dir) return null;
  const found = manifest(join(dir, "android-release.json"));
  if (!found) return null;
  const [code, name, sha, size] = ["versionCode", "versionName", "sha256", "sizeBytes"].map((key) => found.get(key));
  const valid = isInt(code) && Number(code) > 0 && typeof name === "string" && name !== ""
    && typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha) && isInt(size) && sized(join(dir, "nako.apk"), size);
  return valid ? { versionCode: code, versionName: name, sha256: sha, sizeBytes: size, apkUrl: ANDROID_APK_PATH } : null;
}

/** `_published_desktop`: the version and, per platform, the file and its updater signature. */
export function desktopRelease(dir: string | undefined) {
  if (!dir) return null;
  const found = manifest(join(dir, "desktop-release.json"));
  const version = found?.get("version"), platforms = found?.get("platforms");
  if (typeof version !== "string" || !VERSION.test(version) || !(platforms instanceof Map)) return null;
  const files = new Map<string, [string, string]>();
  for (const [platform, entry] of platforms as Map<string, unknown>) {
    if (!DESKTOP_PLATFORM.test(platform) || !(entry instanceof Map)) continue;
    const name = entry.get("file") ?? null, signature = entry.get("signature") ?? null, size = entry.get("sizeBytes") ?? null;
    if (typeof name !== "string" || !DESKTOP_FILE.test(name) || typeof signature !== "string" || !signature) continue;
    if (isInt(size) && sized(join(dir, name), size)) files.set(platform, [name, signature]);
  }
  return files.size ? { version, files } : null;
}

/** The VAPID key Python keeps beside portal.db, as its uncompressed public point. */
function vapidPublicKey(data: string) {
  const jwk = createPrivateKey(readFileSync(join(data, "vapid.pem"))).export({ format: "jwk" });
  return b64url(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]));
}

export type AccountConfig = { data: string; androidCert?: string; androidReleaseDir?: string; desktopReleaseDir?: string };

export function accountRoutes(store: Store, origin: Origin, { data, androidCert, androidReleaseDir, desktopReleaseDir }: AccountConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  let vapid: string | undefined;

  return {
    "GET /api/passkeys": (request) => {
      const current = signedIn(request);
      return json(store.credentials().map((c) => ({
        id: b64url(c.id), label: c.label, created_at: real(c.created_at), last_used_at: real(c.last_used_at), current: Buffer.from(c.id).equals(current),
      })));
    },
    "POST /api/me/name": async (request) => {
      signedIn(request);
      const body = object(await readJson(request, true));
      const raw = pyGet(body, "name");
      const name = pySlice(squash(pyStr(pyTruthy(raw) ? raw : "")), NAME_MAX);
      store.setMeta("name", name);
      return json({ name });
    },
    "GET /api/model-picks": (request) => {
      signedIn(request);
      return json(store.modelPicks());
    },
    "POST /api/model-picks/presets": async (request) => {
      signedIn(request);
      return json(store.putModelPreset(await readJson(request, true)));
    },
    "POST /api/model-picks/presets/{id}/remove": (request, params) => {
      signedIn(request);
      return json(store.removeModelPreset(params.id));
    },
    "POST /api/model-picks/favorites": async (request) => {
      signedIn(request);
      return json(store.toggleModelFavorite(await readJson(request, true)));
    },
    "GET /api/inbox": (request) => {
      signedIn(request);
      return json(store.inbox().map((row) => ({ ...row, created_at: real(row.created_at) })));
    },
    "GET /api/push/key": (request) => {
      signedIn(request);
      vapid ??= vapidPublicKey(data);
      return json({ key: vapid });
    },
    "POST /api/push/subscribe": async (request) => {
      signedIn(request);
      const body = object(await readJson(request, true));
      const raw = pyGet(body, "endpoint");
      const endpoint = pyStr(pyTruthy(raw) ? raw : "");
      const given = pyGet(body, "keys");
      const keys = pyTruthy(given) ? given : new Map();
      // keys.get(...) on a list or a string is an AttributeError: a 500.
      if (!isDict(keys)) throw new TypeError("keys is not an object");
      let scheme: string;
      try {
        scheme = urlsplit(endpoint).scheme;
      } catch (error) {
        throw new PyValueError((error as Error).message);
      }
      if (scheme !== "https" || !pyTruthy(pyGet(keys, "p256dh")) || !pyTruthy(pyGet(keys, "auth"))) throw new PyValueError("That isn't a push subscription");
      store.addPush(endpoint, new Map([["p256dh", pyStr(pyGet(keys, "p256dh"))], ["auth", pyStr(pyGet(keys, "auth"))]]));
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
      const platforms = new Map([...release.files].map(([platform, [name, signature]]) => [platform, { url: `${origin.origin}/desktop/${name}`, signature }]));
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
